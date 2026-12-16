'use strict';

// Everything the project detail page shows, gathered from read-only
// sources: Claude's session files, git, ps and du. Each part fails on its
// own, so one unreadable source leaves the rest of the page working.

const { execFile } = require('child_process');
const path = require('path');
const { claudePath } = require('./claude');
const transcript = require('./transcript');
const { cleanDisplayText } = require('./sanitize');

const GIT_TIMEOUT_MS = 5000;
const PS_TIMEOUT_MS = 3000;
const DU_TIMEOUT_MS = 120000;
const DISK_TTL_MS = 10 * 60 * 1000;
const MAX_CHANGED_FILES = 50;
const MAX_TIMELINE = 60;
const MAX_CONVERSATIONS = 15;

function run(cmd, args, { timeout, cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, cwd, env, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

// ---- git ----

// `git status --porcelain=v1 -z`: "XY path\0", with a second "\0orig" after
// renames and copies.
function parsePorcelain(out) {
  const entries = [];
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i];
    if (item.length < 4) continue;
    const xy = item.slice(0, 2);
    entries.push({ status: xy.trim() || xy, path: item.slice(3) });
    if (xy[0] === 'R' || xy[0] === 'C') i += 1;
  }
  return entries;
}

// `git diff --numstat -z`: "added\tremoved\tpath\0", or for renames
// "added\tremoved\t\0old\0new\0". Binary files show "-".
function parseNumstat(out) {
  const stats = new Map();
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const m = parts[i].match(/^(\d+|-)\t(\d+|-)\t(.*)$/s);
    if (!m) continue;
    let file = m[3];
    if (file === '') {
      file = parts[i + 2] || '';
      i += 2;
    }
    const num = (v) => (v === '-' ? null : Number(v));
    stats.set(file, { added: num(m[1]), removed: num(m[2]) });
  }
  return stats;
}

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };

async function gitChanges(dir) {
  const git = (args) => run('git', ['-C', dir, ...args], { timeout: GIT_TIMEOUT_MS, env: GIT_ENV });
  const [branch, status] = await Promise.all([
    git(['rev-parse', '--abbrev-ref', 'HEAD']).then((s) => s.trim()).catch(() => null),
    git(['status', '--porcelain=v1', '-z', '--untracked-files=normal']),
  ]);
  // A repo with no commits has no HEAD to diff against.
  const numstat = await git(['diff', '--numstat', '-z', 'HEAD']).then(parseNumstat).catch(() => new Map());
  const entries = parsePorcelain(status);
  return {
    branch: branch ? cleanDisplayText(branch, 120) : null,
    total: entries.length,
    files: entries.slice(0, MAX_CHANGED_FILES).map((e) => ({
      path: cleanDisplayText(e.path, 300),
      status: e.status,
      added: numstat.get(e.path)?.added ?? null,
      removed: numstat.get(e.path)?.removed ?? null,
    })),
  };
}

// ---- processes ----

// Sums CPU and resident memory over a process and all its descendants, from
// `ps -A -o pid=,ppid=,pcpu=,rss=` (rss in KiB).
function sumProcessTree(psOutput, rootPid) {
  const procs = new Map();
  const children = new Map();
  for (const line of psOutput.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 4) continue;
    const [pid, ppid, cpu, rss] = [Number(f[0]), Number(f[1]), Number(f[2]), Number(f[3])];
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    procs.set(pid, { cpu: Number.isFinite(cpu) ? cpu : 0, rss: Number.isFinite(rss) ? rss : 0 });
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  if (!procs.has(rootPid)) return null;
  let cpu = 0;
  let rssKb = 0;
  let count = 0;
  const seen = new Set();
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const p = procs.get(pid);
    if (p) {
      cpu += p.cpu;
      rssKb += p.rss;
      count += 1;
    }
    stack.push(...(children.get(pid) || []));
  }
  return { cpu_pct: Math.round(cpu * 10) / 10, rss_bytes: rssKb * 1024, processes: count };
}

async function processStats(panePid) {
  const out = await run('ps', ['-A', '-o', 'pid=,ppid=,pcpu=,rss='], { timeout: PS_TIMEOUT_MS });
  return sumProcessTree(out, panePid);
}

// ---- disk ----

// du on a big repo takes seconds, so it runs in the background at most once
// per DISK_TTL_MS per folder, and the page shows the last result.
const diskCache = new Map();

function diskUsage(dir, logger) {
  const entry = diskCache.get(dir) || { bytes: null, at: null, running: false };
  const stale = !entry.at || Date.now() - entry.at > DISK_TTL_MS;
  if (stale && !entry.running) {
    entry.running = true;
    run('du', ['-sk', dir], { timeout: DU_TIMEOUT_MS })
      .then((out) => {
        const kb = Number(out.trim().split(/\s+/)[0]);
        entry.bytes = Number.isFinite(kb) ? kb * 1024 : null;
      })
      .catch((err) => {
        // du exits non-zero when some files are unreadable but still prints
        // a total; anything else leaves the old value in place.
        const kb = Number(String(err.stdout || '').trim().split(/\s+/)[0]);
        if (Number.isFinite(kb) && kb > 0) entry.bytes = kb * 1024;
        else if (logger) logger.debug({ event: 'disk_usage_failed', code: err.code, signal: err.signal }, 'du failed');
      })
      .finally(() => {
        entry.at = Date.now();
        entry.running = false;
      });
    diskCache.set(dir, entry);
  }
  return { bytes: entry.bytes, measured_at: entry.at ? new Date(entry.at).toISOString() : null, measuring: entry.running };
}

// ---- assembly ----

async function part(name, logger, fn) {
  try {
    return await fn();
  } catch (err) {
    if (logger) logger.debug({ event: 'project_detail_part_failed', part: name, code: err.code }, 'project detail part unavailable');
    return null;
  }
}

function timeline(convState, agents) {
  const events = convState ? convState.events.map((e) => ({ ...e, who: 'main' })) : [];
  for (const a of agents.filter((x) => x.status === 'running')) {
    for (const s of a.steps) events.push({ ...s, who: a.name });
  }
  return events
    .filter((e) => e.at)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, MAX_TIMELINE);
}

async function buildDetail(project, { sessionRunning, panePid, logger }) {
  // Claude records real paths, so a symlinked root is resolved first.
  const dir = await claudePath(project.dir);
  const history = transcript.historyDir(dir);
  const conversations = (await part('conversations', logger, () => transcript.listConversations(history, MAX_CONVERSATIONS))) || [];
  const current = conversations[0] || null;

  const [conv, agents, files, resources] = await Promise.all([
    current ? part('transcript', logger, () => transcript.readTranscript(current.file, dir)) : null,
    current
      ? part('agents', logger, () => transcript.listAgents(path.join(history, current.id), dir, { sessionRunning }))
      : [],
    part('git', logger, () => gitChanges(project.dir)),
    panePid ? part('processes', logger, () => processStats(panePid)) : null,
  ]);

  const titles = await Promise.all(conversations.map((c, i) => (i === 0 && conv
    ? conv.state.aiTitle || conv.state.title
    : part('title', logger, () => transcript.conversationTitle(c)))));

  const s = conv ? conv.state : null;
  return {
    conversation: s && {
      id: current.id,
      title: s.aiTitle || s.title,
      started_at: s.startedAt,
      last_at: s.lastAt,
      model: s.model,
      permission_mode: s.permissionMode,
      last_prompt: s.lastPrompt,
      pr_links: s.prLinks,
      tool_calls: s.toolCalls,
      errors: s.errors,
    },
    usage: s && {
      input_tokens: s.usage.input,
      output_tokens: s.usage.output,
      cache_read_tokens: s.usage.cacheRead,
      cache_creation_tokens: s.usage.cacheCreation,
      partial: conv.partial,
    },
    agents: agents || [],
    timeline: timeline(s, agents || []),
    files,
    resources: {
      process: resources,
      disk: diskUsage(project.dir, logger),
    },
    conversations: conversations.map((c, i) => ({
      id: c.id,
      title: titles[i] || null,
      last_at: c.mtime.toISOString(),
      size_bytes: c.size,
      current: i === 0,
    })),
  };
}

module.exports = {
  buildDetail,
  parseNumstat,
  parsePorcelain,
  sumProcessTree,
};
