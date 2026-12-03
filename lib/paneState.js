'use strict';

const { cleanDisplayText } = require('./sanitize');

// Reads what a Claude Code session is doing from the visible text of its tmux
// pane. Claude Code's screen layout is not a documented interface, so every
// match is loose and anything unrecognized comes back as 'idle' with no
// detail rather than a guess.

const MAX_DETAIL_LENGTH = 160;

// Shown in the footer while Claude is working on a turn.
const WORKING_RE = /\besc to interrupt\b/i;

// Permission prompts, plan approval and multiple-choice questions. These ask
// for a decision and block the session until someone answers.
const NEEDS_INPUT_RES = [
  /\bDo you want to (proceed|make this edit|create|allow|run)\b/i,
  /\bWould you like to proceed\b/i,
  /\bEnter to (select|confirm)\b/i,
  // Dialogs Claude shows at startup (trust prompts, release notices) wait
  // for a key; typing into one queues the text behind it.
  /\bEsc to close\b/i,
  /^\s*❯\s*1\.\s+Yes\b/m,
];

// The spinner line above the input box, e.g. "✻ Churning… (2m 3s · ↓ 1.2k tokens)".
const SPINNER_RE = /^\s*[✻✽✶✳✢·*]\s+(\S.*)$/;

// The summary Claude leaves after a turn, e.g. "✻ Brewed for 6m 37s · done 5:21 PM".
const DONE_RE = /\bdone (\d{1,2}:\d{2}\s?[AP]M|\d{1,2}:\d{2})\b/i;

function cleanLine(line) {
  return cleanDisplayText(line, MAX_DETAIL_LENGTH);
}

// Claude's status line shows plan usage when it is worth showing, e.g.
// "Opus 5.5 · 5h 5% · 7d 13%". Account-wide, not per session.
function parsePlan(text) {
  const five = text.match(/(?:^|\s)5h (\d{1,3})%/m);
  const seven = text.match(/(?:^|\s)7d (\d{1,3})%/m);
  if (!five && !seven) return null;
  const pct = (m) => (m ? Math.min(100, Number(m[1])) : null);
  return { five_hour_pct: pct(five), seven_day_pct: pct(seven) };
}

function parsePane(text) {
  if (typeof text !== 'string' || text.length === 0) return { state: 'idle', detail: null, done_at: null, plan: null };
  const lines = text.split('\n');
  const plan = parsePlan(text);

  if (NEEDS_INPUT_RES.some((re) => re.test(text))) {
    const question = lines.find((l) => NEEDS_INPUT_RES.some((re) => re.test(l)) && !/^\s*❯\s*1\./.test(l));
    return { state: 'needs_input', detail: question ? cleanLine(question) : null, done_at: null, plan };
  }

  if (WORKING_RE.test(text)) {
    // The newest spinner line is the one nearest the bottom.
    const spinner = [...lines].reverse().map((l) => l.match(SPINNER_RE)).find((m) => m && !DONE_RE.test(m[1]));
    return { state: 'working', detail: spinner ? cleanLine(spinner[1]) : null, done_at: null, plan };
  }

  const doneLine = [...lines].reverse().find((l) => DONE_RE.test(l));
  return { state: 'idle', detail: null, done_at: doneLine ? doneLine.match(DONE_RE)[1] : null, plan };
}

module.exports = { MAX_DETAIL_LENGTH, parsePane };
