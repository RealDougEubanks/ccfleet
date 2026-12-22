'use strict';

// Follows one agent-sent prompt through Claude Code's transcript: was it
// picked up, has the turn ended, and what was the final answer. The format is
// internal and undocumented; anything unrecognized leaves the turn unfinished
// rather than guessing that it is done.

const fs = require('fs/promises');
const {
  MAX_FULL_READ_BYTES, MAX_LINE_BYTES, listConversations, newTail, readLines,
} = require('./transcript');

const MARKER = 'ccfleet agent message';
const MAX_REPLY_CHARS = 100000;
// File times and message times come from different clocks' roundings.
const MTIME_SLACK_MS = 5000;

// Claude Code wraps input it takes for a paste in this tag.
const PASTE_TAG_RE = /^\s*<pasted_content[^>]*>\s*/;

const openMarker = (id) => `[${MARKER} ${id}]`;
const closeMarker = (id) => `[end ${MARKER} ${id}]`;

function newTurn(id) {
  return {
    id,
    pickedUp: false,
    // Claude finished answering.
    ended: false,
    // Claude Code recorded the end of the turn, so the screen need not agree.
    confirmed: false,
    // Another prompt followed, so nothing more belongs to this one.
    closed: false,
    interrupted: false,
    apiError: false,
    replyId: null,
    reply: '',
    replyChars: 0,
  };
}

// The text of a prompt record, or null for tool results, injected context and
// anything else of type "user".
function promptText(rec) {
  if (rec.type !== 'user' || rec.isMeta || rec.isCompactSummary) return null;
  const content = rec.message && rec.message.content;
  if (typeof content === 'string') return content.trimStart().replace(PASTE_TAG_RE, '');
  if (!Array.isArray(content)) return null;
  const texts = content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text);
  return texts.length ? texts.join('\n').trimStart().replace(PASTE_TAG_RE, '') : null;
}

function reopen(turn) {
  Object.assign(turn, { ended: false, confirmed: false });
}

function applyPrompt(turn, text) {
  if (text.startsWith('[Request interrupted by user')) {
    Object.assign(turn, { ended: true, confirmed: true, interrupted: true });
  } else if (text.startsWith('<task-notification>')) {
    // A background task of this turn reported back; claude carries on.
    reopen(turn);
  } else {
    turn.closed = true;
  }
}

function applyAssistant(turn, rec) {
  const msg = rec.message;
  if (!msg || typeof msg !== 'object') return;
  // One message is written as several records, one per content block.
  if (msg.id !== turn.replyId || msg.id === undefined) Object.assign(turn, { replyId: msg.id, reply: '', replyChars: 0 });
  turn.apiError = rec.isApiErrorMessage === true;
  turn.confirmed = false;
  turn.ended = typeof msg.stop_reason === 'string' && !['tool_use', 'pause_turn'].includes(msg.stop_reason);
  for (const b of Array.isArray(msg.content) ? msg.content : []) {
    if (!b || b.type !== 'text' || typeof b.text !== 'string') continue;
    const text = turn.reply ? `\n${b.text}` : b.text;
    turn.replyChars += text.length;
    turn.reply = (turn.reply + text).slice(0, MAX_REPLY_CHARS);
  }
}

function applyTurnRecord(turn, rec) {
  if (!rec || typeof rec !== 'object' || rec.isSidechain || turn.closed) return;
  const prompt = promptText(rec);
  if (!turn.pickedUp) {
    if (prompt !== null && prompt.startsWith(openMarker(turn.id))) turn.pickedUp = true;
    return;
  }
  if (prompt !== null) applyPrompt(turn, prompt);
  else if (rec.type === 'assistant') applyAssistant(turn, rec);
  else if (rec.type === 'user' && !rec.isMeta) reopen(turn);
  else if (rec.type === 'system' && rec.subtype === 'turn_duration') Object.assign(turn, { ended: true, confirmed: true });
}

function applyTurnLine(turn, line) {
  if (!line || line.length > MAX_LINE_BYTES) return;
  // Most of a transcript comes before the message; skip parsing it.
  if (!turn.pickedUp && !line.includes(turn.id)) return;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    // A torn or foreign line; the rest of the file still counts.
    return;
  }
  applyTurnRecord(turn, rec);
}

// Finds the message in the project's conversations and follows it. Each poll
// reads only what was appended since the last one.
function createTurnReader(historyDir, message) {
  const sentAt = Date.parse(message.at);
  const files = new Map();
  let found = null;

  async function readOn(file) {
    const { size, ino } = await fs.stat(file);
    let entry = files.get(file);
    if (!entry || entry.ino !== ino || size < entry.tail.offset) {
      entry = { ino, tail: newTail(Math.max(0, size - MAX_FULL_READ_BYTES)), turn: newTurn(message.id) };
      files.set(file, entry);
    }
    if (size > entry.tail.offset) await readLines(file, entry.tail, size, (line) => applyTurnLine(entry.turn, line));
    return entry.turn;
  }

  async function poll() {
    if (found) return readOn(found);
    for (const conv of await listConversations(historyDir)) {
      if (conv.mtime.getTime() < sentAt - MTIME_SLACK_MS) continue;
      const turn = await readOn(conv.file);
      if (turn.pickedUp) {
        found = conv.file;
        return turn;
      }
    }
    return newTurn(message.id);
  }

  return { poll };
}

// `state` is what the session is doing now; a turn whose end was not recorded
// counts as over only once claude has stopped working.
function isTurnOver(turn, state) {
  return turn.pickedUp && (turn.closed || turn.confirmed || (turn.ended && state !== 'working'));
}

module.exports = { MARKER, applyTurnRecord, closeMarker, createTurnReader, isTurnOver, newTurn, openMarker, promptText };
