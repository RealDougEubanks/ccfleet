'use strict';

// Reads Claude Code's own session files under ~/.claude/projects/<encoded
// project path>/. The format is internal and undocumented: every field here
// is optional, unknown record types are skipped, and ccfleet never writes to
// these files. Prompt and tool text read here goes to the dashboard only and
// is never logged.

const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { encodeProjectPath } = require('./claude');
const { cleanDisplayText } = require('./sanitize');

const SESSION_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const AGENT_META_RE = /^agent-([a-z0-9]{1,64})\.meta\.json$/;
const MAX_TEXT_LENGTH = 200;
const MAX_EVENTS = 80;
const MAX_TOOL_IDS = 300;
const MAX_PR_LINKS = 5;
// A transcript bigger than this is read from its last TAIL_BYTES only, and
// its token totals are marked partial.
const MAX_FULL_READ_BYTES = 64 * 1024 * 1024;
const TAIL_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
// Request blobs can be megabytes on one line and carry nothing shown here.
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_FILES = 64;
const MAX_META_BYTES = 64 * 1024;
const TITLE_TAIL_BYTES = 256 * 1024;
// Output tokens are also counted per quarter hour, which lines up with
// midnight in every time zone. About two days are kept.
const BUCKET_MS = 15 * 60 * 1000;
const MAX_BUCKETS = 200;
const MAX_USAGE_CACHED = 2000;
// An interrupted subagent is never marked finished, so one that has written
// nothing for this long is not counted as running.
const AGENT_QUIET_MS = 10 * 60 * 1000;

function historyDir(projectDir) {
  return path.join(os.homedir(), '.claude', 'projects', encodeProjectPath(projectDir));
}

const clean = (text) => cleanDisplayText(text, MAX_TEXT_LENGTH);
const firstLine = (text) => String(text ?? '').trim().split('\n')[0];
const isTime = (ts) => typeof ts === 'string' && !Number.isNaN(Date.parse(ts));

function relativePath(p, projectDir) {
  if (typeof p !== 'string') return '';
  if (projectDir && p.startsWith(projectDir + path.sep)) return p.slice(projectDir.length + 1);
  const home = os.homedir();
  return p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
}

// "Bash npm test", "Edit lib/app.js", "github: create_issue". Only fields
// that say what the call is about; full tool input never leaves this module.
function toolLabel(name, input, projectDir) {
  const i = input && typeof input === 'object' ? input : {};
  let summary = '';
  switch (name) {
    case 'Bash': summary = i.description || firstLine(i.command); break;
    case 'Read': case 'Edit': case 'Write': case 'NotebookEdit':
      summary = relativePath(i.file_path || i.notebook_path, projectDir); break;
    case 'Grep': case 'Glob': summary = i.pattern; break;
    case 'Agent': case 'Task': summary = i.description; break;
    case 'WebFetch': summary = i.url; break;
    case 'WebSearch': summary = i.query; break;
    case 'Skill': summary = i.skill; break;
    default: break;
  }
  const mcp = typeof name === 'string' && name.match(/^mcp__(.+?)__(.+)$/);
  const shown = mcp ? `${mcp[1]}: ${mcp[2]}` : String(name || 'tool');
  return clean(summary ? `${shown} ${summary}` : shown);
}

function emptyState() {
  return {
    title: null,
    aiTitle: null,
    lastPrompt: null,
    permissionMode: null,
    model: null,
    startedAt: null,
    lastAt: null,
    prLinks: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    lastUsageId: null,
    outputBuckets: new Map(), // bucket start -> output tokens
    events: [],
    toolLabels: new Map(),
    toolCalls: 0,
    errors: 0,
  };
}

function pushEvent(state, at, kind, text) {
  if (!text) return;
  state.events.push({ at, kind, text });
  if (state.events.length > MAX_EVENTS) state.events.shift();
}

function rememberTool(state, id, label) {
  if (typeof id !== 'string') return;
  state.toolLabels.set(id, label);
  if (state.toolLabels.size > MAX_TOOL_IDS) state.toolLabels.delete(state.toolLabels.keys().next().value);
}

function textOf(block) {
  if (typeof block === 'string') return block;
  if (Array.isArray(block)) return block.map(textOf).join(' ');
  if (block && typeof block === 'object' && typeof block.text === 'string') return block.text;
  return '';
}

function addOutput(state, at, tokens) {
  if (!at || !tokens) return;
  const bucket = Math.floor(Date.parse(at) / BUCKET_MS) * BUCKET_MS;
  state.outputBuckets.set(bucket, (state.outputBuckets.get(bucket) || 0) + tokens);
  if (state.outputBuckets.size > MAX_BUCKETS) state.outputBuckets.delete(state.outputBuckets.keys().next().value);
}

function applyAssistant(state, rec, at, projectDir) {
  const msg = rec.message;
  if (!msg || typeof msg !== 'object') return;
  if (typeof msg.model === 'string') state.model = msg.model;
  // One reply is written as several records that repeat the same usage.
  if (msg.usage && msg.id !== state.lastUsageId) {
    state.lastUsageId = msg.id;
    const u = msg.usage;
    const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
    state.usage.input += n(u.input_tokens);
    state.usage.output += n(u.output_tokens);
    addOutput(state, at, n(u.output_tokens));
    state.usage.cacheRead += n(u.cache_read_input_tokens);
    state.usage.cacheCreation += n(u.cache_creation_input_tokens);
  }
  for (const block of Array.isArray(msg.content) ? msg.content : []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') {
      pushEvent(state, at, 'reply', clean(block.text));
    } else if (block.type === 'tool_use') {
      const label = toolLabel(block.name, block.input, projectDir);
      state.toolCalls += 1;
      rememberTool(state, block.id, label);
      pushEvent(state, at, block.name === 'Agent' || block.name === 'Task' ? 'agent' : 'tool', label);
    }
  }
}

function applyUser(state, rec, at) {
  if (rec.isMeta || rec.isCompactSummary) return;
  const content = rec.message && rec.message.content;
  if (typeof content === 'string') {
    // Slash commands and their output arrive wrapped in tags; they aren't prompts.
    if (!content.trimStart().startsWith('<')) pushEvent(state, at, 'prompt', clean(content));
    return;
  }
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && !block.text.trimStart().startsWith('<')) {
      pushEvent(state, at, 'prompt', clean(block.text));
    } else if (block.type === 'tool_result' && block.is_error === true) {
      state.errors += 1;
      const label = state.toolLabels.get(block.tool_use_id) || 'tool call';
      pushEvent(state, at, 'error', clean(`${label} failed: ${firstLine(textOf(block.content))}`));
    }
  }
}

function applyRecord(state, rec, projectDir, { sidechain = false } = {}) {
  if (!rec || typeof rec !== 'object') return;
  if (Boolean(rec.isSidechain) !== sidechain) return;
  const at = isTime(rec.timestamp) ? rec.timestamp : null;
  switch (rec.type) {
    case 'custom-title': if (typeof rec.customTitle === 'string') state.title = clean(rec.customTitle); return;
    case 'ai-title': if (typeof rec.aiTitle === 'string') state.aiTitle = clean(rec.aiTitle); return;
    case 'last-prompt': if (typeof rec.lastPrompt === 'string') state.lastPrompt = clean(rec.lastPrompt); return;
    case 'permission-mode': if (typeof rec.permissionMode === 'string') state.permissionMode = clean(rec.permissionMode); return;
    case 'pr-link':
      if (typeof rec.prUrl === 'string' && /^https:\/\//.test(rec.prUrl) && !state.prLinks.some((p) => p.url === rec.prUrl)) {
        state.prLinks.push({ number: Number.isInteger(rec.prNumber) ? rec.prNumber : null, url: rec.prUrl.slice(0, 300) });
        if (state.prLinks.length > MAX_PR_LINKS) state.prLinks.shift();
      }
      return;
    case 'assistant':
    case 'user':
      if (at) {
        state.startedAt = state.startedAt || at;
        state.lastAt = at;
      }
      if (rec.type === 'assistant') applyAssistant(state, rec, at, projectDir);
      else applyUser(state, rec, at);
      return;
    default:
  }
}

function applyLine(state, line, projectDir, opts) {
  if (!line || line.length > MAX_LINE_BYTES) return;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    // A torn or foreign line; the rest of the file still counts.
    return;
  }
  applyRecord(state, rec, projectDir, opts);
}

// Per-file cache so each poll reads only what was appended since the last.
const cache = new Map();

async function readTranscript(file, projectDir, opts = {}) {
  const st = await fs.stat(file);
  let entry = cache.get(file);
  if (!entry || entry.ino !== st.ino || st.size < entry.offset) {
    const partial = st.size > MAX_FULL_READ_BYTES;
    entry = { ...newTail(partial ? st.size - TAIL_BYTES : 0), ino: st.ino, partial, state: emptyState() };
  }
  if (st.size > entry.offset) await readLines(file, entry, st.size, (line) => applyLine(entry.state, line, projectDir, opts));
  cache.delete(file);
  cache.set(file, entry);
  if (cache.size > MAX_CACHED_FILES) cache.delete(cache.keys().next().value);
  return { state: entry.state, partial: entry.partial, size: st.size, mtime: st.mtime };
}

// A position in a file being appended to. Starting past 0 skips the first,
// probably cut, line.
function newTail(offset) {
  return { offset, rest: '', skipLine: offset > 0, decoder: new StringDecoder('utf8') };
}

// Calls onLine for each complete line between the tail's position and `end`.
async function readLines(file, entry, end, onLine) {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(READ_CHUNK_BYTES);
    while (entry.offset < end) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(READ_CHUNK_BYTES, end - entry.offset), entry.offset);
      if (bytesRead === 0) break;
      entry.offset += bytesRead;
      const lines = (entry.rest + entry.decoder.write(buf.subarray(0, bytesRead))).split('\n');
      entry.rest = lines.pop();
      if (entry.rest.length > MAX_LINE_BYTES) {
        entry.rest = '';
        entry.skipLine = true;
      }
      for (const line of lines) {
        if (entry.skipLine) {
          entry.skipLine = false;
          continue;
        }
        onLine(line);
      }
      // Large first reads give other requests a turn between chunks.
      await new Promise((resolve) => { setImmediate(resolve); });
    }
  } finally {
    await fh.close();
  }
}

// Conversations for a project, newest first. The newest is the one
// `claude --continue` opens.
async function listConversations(dir, limit = 20) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const files = [];
  for (const name of names) {
    const m = name.match(SESSION_FILE_RE);
    if (!m) continue;
    try {
      const st = await fs.stat(path.join(dir, name));
      if (st.isFile()) files.push({ id: m[1], file: path.join(dir, name), size: st.size, mtime: st.mtime });
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return files.slice(0, limit);
}

const titleCache = new Map();

// Older conversations only need a title; read the end of the file for the
// last title record instead of the whole transcript.
async function conversationTitle(conv) {
  const key = `${conv.file}:${conv.mtime.getTime()}:${conv.size}`;
  if (titleCache.has(key)) return titleCache.get(key);
  const state = emptyState();
  const fh = await fs.open(conv.file, 'r');
  try {
    const len = Math.min(conv.size, TITLE_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, conv.size - len);
    const lines = buf.toString('utf8').split('\n');
    if (len < conv.size) lines.shift();
    for (const line of lines) {
      if (line.includes('"ai-title"') || line.includes('"custom-title"')) applyLine(state, line, null);
    }
  } finally {
    await fh.close();
  }
  const title = state.aiTitle || state.title;
  titleCache.set(key, title);
  if (titleCache.size > 500) titleCache.delete(titleCache.keys().next().value);
  return title;
}

async function readAgentMeta(file) {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(MAX_META_BYTES);
    const { bytesRead } = await fh.read(buf, 0, MAX_META_BYTES, 0);
    return JSON.parse(buf.toString('utf8', 0, bytesRead));
  } finally {
    await fh.close();
  }
}

// Subagents a conversation started, newest activity first. An agent without
// `finished` in a session that is no longer running is reported as stopped,
// since nothing will finish it.
async function listAgents(conversationDir, projectDir, { sessionRunning, limit = 20 }) {
  const dir = path.join(conversationDir, 'subagents');
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const agents = [];
  for (const name of names) {
    const m = name.match(AGENT_META_RE);
    if (!m) continue;
    let meta;
    try {
      meta = await readAgentMeta(path.join(dir, name));
    } catch {
      // Unreadable or half-written meta: skip this agent rather than guess.
      continue;
    }
    let transcript = null;
    try {
      transcript = await readTranscript(path.join(dir, `agent-${m[1]}.jsonl`), projectDir, { sidechain: true });
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const st = transcript ? transcript.state : emptyState();
    const tools = st.events.filter((e) => e.kind === 'tool' || e.kind === 'agent' || e.kind === 'error');
    let status = 'running';
    if (meta.finished === true) status = 'finished';
    else if (!sessionRunning) status = 'stopped';
    const u = st.usage;
    agents.push({
      id: m[1],
      name: clean(meta.name || meta.agentType || 'agent'),
      type: clean(meta.agentType || ''),
      description: clean(meta.description || ''),
      model: typeof meta.model === 'string' ? clean(meta.model) : null,
      status,
      started_at: st.startedAt,
      last_at: st.lastAt,
      tool_calls: st.toolCalls,
      errors: st.errors,
      last_action: tools.length ? tools[tools.length - 1].text : null,
      steps: tools.slice(-6).reverse(),
      tokens: { input: u.input + u.cacheRead + u.cacheCreation, output: u.output },
    });
  }
  agents.sort((a, b) => String(b.last_at || '').localeCompare(String(a.last_at || '')));
  return agents.slice(0, limit);
}

// How many subagents of a conversation are running now.
async function countRunningAgents(dir, conversationId, now = Date.now()) {
  const agentsDir = path.join(dir, conversationId, 'subagents');
  let names;
  try {
    names = await fs.readdir(agentsDir);
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
  let running = 0;
  for (const name of names) {
    const m = name.match(AGENT_META_RE);
    if (!m) continue;
    try {
      const st = await fs.stat(path.join(agentsDir, `agent-${m[1]}.jsonl`));
      if (now - st.mtimeMs > AGENT_QUIET_MS) continue;
      if ((await readAgentMeta(path.join(agentsDir, name))).finished !== true) running += 1;
    } catch {
      // Missing or half-written files: not counted rather than guessed.
    }
  }
  return running;
}

// file -> { key, buckets, partial }. Smaller than the transcript cache, so
// files that no longer change are read once.
const usageCache = new Map();

async function outputBuckets(file, st, projectDir, opts) {
  const key = `${st.size}:${st.mtimeMs}`;
  const known = usageCache.get(file);
  if (known && known.key === key) return known;
  const { state, partial } = await readTranscript(file, projectDir, opts);
  const entry = { key, buckets: new Map(state.outputBuckets), partial };
  usageCache.delete(file);
  usageCache.set(file, entry);
  if (usageCache.size > MAX_USAGE_CACHED) usageCache.delete(usageCache.keys().next().value);
  return entry;
}

// Output tokens written since `from` in every conversation of a project,
// subagents included. `partial` when a file was too big to read whole.
async function outputTokensSince(dir, projectDir, from) {
  const total = { tokens: 0, partial: false };
  async function add(file, opts) {
    const st = await fs.stat(file);
    if (st.mtimeMs < from) return;
    const { buckets, partial } = await outputBuckets(file, st, projectDir, opts);
    for (const [at, n] of buckets) if (at >= from) total.tokens += n;
    total.partial = total.partial || partial;
  }
  for (const conv of await listConversations(dir, MAX_CACHED_FILES)) {
    if (conv.mtime.getTime() >= from) await add(conv.file, {});
    const agentsDir = path.join(dir, conv.id, 'subagents');
    let names = [];
    try {
      names = await fs.readdir(agentsDir);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    for (const name of names) {
      if (!/^agent-[a-z0-9]{1,64}\.jsonl$/.test(name)) continue;
      await add(path.join(agentsDir, name), { sidechain: true });
    }
  }
  return total;
}

module.exports = {
  MAX_EVENTS,
  MAX_FULL_READ_BYTES,
  MAX_LINE_BYTES,
  MAX_TEXT_LENGTH,
  applyRecord,
  conversationTitle,
  countRunningAgents,
  emptyState,
  historyDir,
  listAgents,
  listConversations,
  newTail,
  readLines,
  outputTokensSince,
  readTranscript,
  toolLabel,
};
