'use strict';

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
  /\bEnter to select\b/i,
  /^\s*❯\s*1\.\s+Yes\b/m,
];

// The spinner line above the input box, e.g. "✻ Churning… (2m 3s · ↓ 1.2k tokens)".
const SPINNER_RE = /^\s*[✻✽✶✳✢·*]\s+(\S.*)$/;

// The summary Claude leaves after a turn, e.g. "✻ Brewed for 6m 37s · done 5:21 PM".
const DONE_RE = /\bdone (\d{1,2}:\d{2}\s?[AP]M|\d{1,2}:\d{2})\b/i;

// Strips control characters so pane text can never carry terminal escapes
// or layout tricks into the dashboard, then trims to a short single line.
function cleanLine(line) {
  const text = String(line)
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX_DETAIL_LENGTH ? `${text.slice(0, MAX_DETAIL_LENGTH - 1)}…` : text;
}

function parsePane(text) {
  if (typeof text !== 'string' || text.length === 0) return { state: 'idle', detail: null, done_at: null };
  const lines = text.split('\n');

  if (NEEDS_INPUT_RES.some((re) => re.test(text))) {
    const question = lines.find((l) => NEEDS_INPUT_RES.some((re) => re.test(l)) && !/^\s*❯\s*1\./.test(l));
    return { state: 'needs_input', detail: question ? cleanLine(question) : null, done_at: null };
  }

  if (WORKING_RE.test(text)) {
    // The newest spinner line is the one nearest the bottom.
    const spinner = [...lines].reverse().map((l) => l.match(SPINNER_RE)).find((m) => m && !DONE_RE.test(m[1]));
    return { state: 'working', detail: spinner ? cleanLine(spinner[1]) : null, done_at: null };
  }

  const doneLine = [...lines].reverse().find((l) => DONE_RE.test(l));
  return { state: 'idle', detail: null, done_at: doneLine ? doneLine.match(DONE_RE)[1] : null };
}

module.exports = { MAX_DETAIL_LENGTH, parsePane };
