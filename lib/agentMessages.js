'use strict';

// The record of prompts agents sent to sessions: ids, who, when, size and
// hash, never the text. Rate limits and hop counts are worked out from it, so
// a ccfleet restart does not reset them. Kept in agent-messages.json in the
// state directory; if that file is unreadable, nothing is sent.

const { createHash, randomBytes } = require('crypto');
const { z } = require('zod');
const { isValidProjectKey } = require('./roots');
const { MAX_SENDER_LENGTH } = require('./schedules');
const { codedError, createQueue, readJsonFile, writeJsonAtomic } = require('./stateDir');

const FILE_NAME = 'agent-messages.json';
const MAX_MESSAGES = 1000;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MESSAGE_ID_RE = /^[a-f0-9]{32}$/;

// Constants, not settings: ccfleet's .env can be edited through its own API.
const HOUR_MS = 60 * 60 * 1000;
const LIMITS = { sender: 30, target: 12, total: 60 };
const MAX_HOPS = 2;
// How long after receiving an agent's prompt a session's own sends still
// count as part of that chain.
const CHAIN_MS = 2 * HOUR_MS;

const messageSchema = z.object({
  id: z.string().regex(MESSAGE_ID_RE),
  project: z.string().refine(isValidProjectKey),
  sender: z.string().min(1).max(MAX_SENDER_LENGTH),
  hop: z.number().int().min(1).max(100),
  at: z.string().datetime(),
  chars: z.number().int().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  schedule_id: z.string().max(64).nullable(),
}).strict();

const fileSchema = z.object({
  version: z.literal(1),
  messages: z.array(messageSchema).max(MAX_MESSAGES),
}).strict();

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const serialized = createQueue();

async function load() {
  const parsed = await readJsonFile(FILE_NAME, fileSchema, 'AGENT_MESSAGES');
  return parsed ? parsed.messages : [];
}

const save = (messages) => writeJsonAtomic(FILE_NAME, { version: 1, messages: messages.slice(-MAX_MESSAGES) });

const since = (messages, ms, now) => messages.filter((m) => now - Date.parse(m.at) < ms);

// The hop a prompt from this sender would be: 1 when it has not itself been
// prompted by an agent lately, else one more than the longest chain it is in.
async function nextHop(sender, now = Date.now()) {
  const received = since(await load(), CHAIN_MS, now).filter((m) => m.project === sender);
  return received.reduce((max, m) => Math.max(max, m.hop), 0) + 1;
}

function assertHop(hop) {
  if (hop > MAX_HOPS) {
    throw codedError('HOP_LIMIT', `not sent: this would be hop ${hop} in a chain of agents prompting agents, and the limit is ${MAX_HOPS}; leave the next step to the user`);
  }
}

// Counts and records a prompt that is about to be typed. Throws HOP_LIMIT or
// RATE_LIMITED, recording nothing.
function reserve({ project, sender, hop, text, scheduleId = null }, now = Date.now()) {
  assertHop(hop);
  return serialized(async () => {
    const messages = since(await load(), KEEP_MS, now);
    const hour = since(messages, HOUR_MS, now);
    const counts = {
      sender: hour.filter((m) => m.sender === sender).length,
      target: hour.filter((m) => m.project === project).length,
      total: hour.length,
    };
    const over = Object.keys(LIMITS).find((k) => counts[k] >= LIMITS[k]);
    if (over) {
      const what = { sender: 'from this sender', target: 'to this project', total: 'on this host' }[over];
      throw codedError('RATE_LIMITED', `not sent: the limit is ${LIMITS[over]} agent prompts an hour ${what}`);
    }
    const message = {
      id: randomBytes(16).toString('hex'), project, sender, hop, at: new Date(now).toISOString(), chars: text.length, sha256: sha256(text), schedule_id: scheduleId,
    };
    await save([...messages, message]);
    return message;
  });
}

async function getMessage(id) {
  if (!MESSAGE_ID_RE.test(String(id))) return null;
  return (await load()).find((m) => m.id === id) || null;
}

// Follows a project rename, so renaming neither loses replies nor resets
// limits and hop counts.
function moveProject(fromKey, toKey) {
  return serialized(async () => {
    const messages = await load();
    const moved = (key) => (key === fromKey ? toKey : key);
    if (!messages.some((m) => m.project === fromKey || m.sender === fromKey)) return;
    await save(messages.map((m) => ({ ...m, project: moved(m.project), sender: moved(m.sender) })));
  });
}

module.exports = { CHAIN_MS, LIMITS, MAX_HOPS, MESSAGE_ID_RE, assertHop, getMessage, moveProject, nextHop, reserve, sha256 };
