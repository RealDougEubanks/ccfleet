'use strict';

// What a project was asked and what it answered since a given time, read from
// Claude Code's transcripts: one entry per turn with the prompt and Claude's
// last text in that turn. The text goes to the summary writer only and is
// never logged.

const { promptText } = require('./agentTurn');
const { cleanDisplayText } = require('./sanitize');
const { MAX_LINE_BYTES, listConversations, newTail, readLines } = require('./transcript');

const MAX_CONVERSATIONS = 5;
const MAX_TURNS = 6;
const MAX_ASKED = 300;
const MAX_REPLY = 1200;
// Enough for a night's work; older text in a bigger file is not needed.
const TAIL_BYTES = 16 * 1024 * 1024;

function lastText(rec) {
  const content = rec.message && rec.message.content;
  if (!Array.isArray(content)) return '';
  const block = content.findLast((b) => b && b.type === 'text' && typeof b.text === 'string');
  return block ? block.text : '';
}

// Commands, task notifications and interruptions arrive as prompts too, but
// nobody asked anything in them.
const isAsked = (text) => text !== null && text !== '' && !text.startsWith('<') && !text.startsWith('[Request interrupted');

function applyRecord(turns, rec, from) {
  if (!rec || typeof rec !== 'object' || rec.isSidechain) return;
  const at = Date.parse(rec.timestamp);
  if (!(at >= from)) return;
  const asked = promptText(rec);
  if (isAsked(asked)) {
    turns.push({ at, asked: cleanDisplayText(asked, MAX_ASKED), reply: null });
    return;
  }
  if (rec.type !== 'assistant') return;
  const text = lastText(rec);
  if (!text) return;
  // The turn began before `from`.
  if (!turns.length) turns.push({ at, asked: null, reply: null });
  turns[turns.length - 1].reply = cleanDisplayText(text, MAX_REPLY);
}

async function turnsInFile(conv, from) {
  const turns = [];
  await readLines(conv.file, newTail(Math.max(0, conv.size - TAIL_BYTES)), conv.size, (line) => {
    if (!line || line.length > MAX_LINE_BYTES) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      // A torn or foreign line; the rest of the file still counts.
      return;
    }
    applyRecord(turns, rec, from);
  });
  return turns;
}

// Oldest first, at most the last MAX_TURNS.
async function recentTurns(historyDir, from) {
  const turns = [];
  for (const conv of await listConversations(historyDir, MAX_CONVERSATIONS)) {
    if (conv.mtime.getTime() >= from) turns.push(...await turnsInFile(conv, from));
  }
  return turns.sort((a, b) => a.at - b.at).slice(-MAX_TURNS).map(({ asked, reply }) => ({ asked, reply }));
}

module.exports = { MAX_TURNS, recentTurns };
