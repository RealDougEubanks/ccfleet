'use strict';

// Event history: one JSON object per line in <state dir>/events.jsonl,
// appended as events happen. The same events are kept in memory for queries,
// so the size cap bounds both. When the file passes the cap it is rewritten
// without expired events and trimmed to 80% of the cap, oldest first.

const fs = require('fs/promises');
const path = require('path');
const { randomBytes } = require('crypto');
const { eventSchema } = require('./eventSchema');
const { codedError, createQueue, stateDir } = require('./stateDir');

const FILE_NAME = 'events.jsonl';
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_MAX_MB = 5;
const TRIM_TO = 0.8;
const DAY_MS = 24 * 60 * 60 * 1000;

function intSetting(env, name, max, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw codedError('EVENTS_CONFIG_INVALID', `${name} must be a whole number from 1 to ${max}`);
  return n;
}

function storeConfig(env = process.env) {
  return {
    retentionMs: intSetting(env, 'CCFLEET_EVENTS_RETENTION_DAYS', 365, DEFAULT_RETENTION_DAYS) * DAY_MS,
    maxBytes: intSetting(env, 'CCFLEET_EVENTS_MAX_MB', 100, DEFAULT_MAX_MB) * 1024 * 1024,
  };
}

function parseLine(line) {
  try {
    const parsed = eventSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function publicEvent(e) {
  const out = {
    id: e.id, at: e.at, type: e.type, source: e.source, project: e.project,
    claude_session_id: e.claude_session_id ?? null, reason: e.reason ?? null,
  };
  if (e.previous_project) out.previous_project = e.previous_project;
  return out;
}

function createEventStore({ logger, retentionMs, maxBytes, now = Date.now }) {
  const serialized = createQueue();
  let entries = []; // { event, bytes }, oldest first
  let lastId = 0;
  let savedId = 0; // newest event that a rewrite has put in the file
  let fileBytes = 0;
  let needsNewline = false;
  let loading = null;

  const filePath = () => path.join(stateDir(), FILE_NAME);

  // Reads at most the last maxBytes, so an oversized file cannot exhaust memory.
  async function readTail() {
    let fh;
    try {
      fh = await fs.open(filePath(), 'r');
    } catch (err) {
      if (err.code === 'ENOENT') return { text: '', size: 0, cut: false };
      throw err;
    }
    try {
      const { size } = await fh.stat();
      const length = Math.min(size, maxBytes);
      const { buffer, bytesRead } = await fh.read(Buffer.alloc(length), 0, length, size - length);
      return { text: buffer.toString('utf8', 0, bytesRead), size, cut: size > length };
    } finally {
      await fh.close();
    }
  }

  async function load() {
    try {
      const { text, size, cut } = await readTail();
      const lines = text.split('\n');
      if (cut) lines.shift();
      let skipped = 0;
      for (const line of lines) {
        if (!line) continue;
        const event = parseLine(line);
        // IDs must keep rising for paging to work; a line that breaks the order is damaged.
        if (!event || event.id <= lastId) {
          skipped += 1;
          continue;
        }
        entries.push({ event, bytes: Buffer.byteLength(line) + 1 });
        lastId = event.id;
      }
      fileBytes = size;
      needsNewline = text.length > 0 && !text.endsWith('\n');
      if (skipped) logger.warn({ event: 'events_lines_skipped', skipped }, 'event history has unreadable lines; they were skipped');
    } catch (err) {
      logger.error({ event: 'events_unreadable', code: err.code }, 'event history could not be read; starting with an empty one');
    }
  }

  function ready() {
    if (!loading) loading = load();
    return loading;
  }

  function dropExpired() {
    const cutoff = now() - retentionMs;
    let n = 0;
    while (n < entries.length && Date.parse(entries[n].event.at) < cutoff) n += 1;
    if (n) entries.splice(0, n);
  }

  async function rewrite() {
    dropExpired();
    let total = entries.reduce((sum, e) => sum + e.bytes, 0);
    let n = 0;
    while (n < entries.length && total > maxBytes * TRIM_TO) {
      total -= entries[n].bytes;
      n += 1;
    }
    entries.splice(0, n);
    const newest = entries.length ? entries[entries.length - 1].event.id : 0;
    const body = entries.map((e) => `${JSON.stringify(e.event)}\n`).join('');
    const file = filePath();
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmp, body, { mode: 0o600 });
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
    savedId = newest;
    fileBytes = Buffer.byteLength(body);
    needsNewline = false;
  }

  async function write(id, line) {
    // A rewrite also saves events that were still waiting for their turn.
    if (id <= savedId) return;
    try {
      await fs.mkdir(stateDir(), { recursive: true, mode: 0o700 });
      const text = needsNewline ? `\n${line}` : line;
      const oldest = entries[0];
      // A day of slack, so a rewrite drops a batch instead of one line at a time.
      const stale = oldest && Date.parse(oldest.event.at) < now() - retentionMs - DAY_MS;
      if (stale || fileBytes + Buffer.byteLength(text) > maxBytes) {
        // The new event is already in memory, so the rewrite includes it.
        await rewrite();
        return;
      }
      await fs.appendFile(filePath(), text, { mode: 0o600 });
      fileBytes += Buffer.byteLength(text);
      needsNewline = false;
    } catch (err) {
      // The append may have stopped part-way through the line.
      needsNewline = true;
      logger.error({ event: 'events_write_failed', code: err.code }, 'event was not saved to the history file');
    }
  }

  // Adds an event and returns it. Throws EVENT_INVALID for a bad one; a disk
  // failure is logged and the event stays available until ccfleet restarts.
  async function append(fields) {
    await ready();
    const t = now();
    const candidate = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined));
    // Millisecond time, bumped when taken: IDs keep rising across restarts
    // even if the file is deleted.
    const parsed = eventSchema.safeParse({ ...candidate, id: Math.max(lastId + 1, t), at: new Date(t).toISOString() });
    if (!parsed.success) throw codedError('EVENT_INVALID', 'invalid event');
    const event = parsed.data;
    lastId = event.id;
    const line = `${JSON.stringify(event)}\n`;
    entries.push({ event, bytes: Buffer.byteLength(line) });
    serialized(() => write(event.id, line));
    return publicEvent(event);
  }

  // Newest first. `before` is the cursor from the previous page.
  async function query({ project, types, since, before, limit }) {
    await ready();
    const cutoff = Math.max(now() - retentionMs, since ?? 0);
    const events = [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const { event } = entries[i];
      if (Date.parse(event.at) < cutoff) break;
      if (before !== undefined && event.id >= before) continue;
      if (project && event.project !== project) continue;
      if (types && !types.includes(event.type)) continue;
      if (events.length === limit) return { events, next_cursor: events[limit - 1].id };
      events.push(publicEvent(event));
    }
    return { events, next_cursor: null };
  }

  // Up to `limit` events newer than `id`, oldest first; `more` when some
  // were left out. Synchronous, so a stream can subscribe without a gap.
  function after(id, limit) {
    let start = entries.length;
    while (start > 0 && entries[start - 1].event.id > id) start -= 1;
    const more = entries.length - start > limit;
    return { events: entries.slice(more ? -limit : start).map((e) => publicEvent(e.event)), more };
  }

  return { after, append, flush: () => serialized(() => {}), query, ready };
}

module.exports = { FILE_NAME, createEventStore, storeConfig };
