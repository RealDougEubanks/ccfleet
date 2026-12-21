'use strict';

const { cleanDisplayText } = require('./sanitize');

// Reads what a Claude Code session is doing from the visible text of its tmux
// pane. Claude Code's screen layout is not a documented interface, so every
// match is loose and anything unrecognized comes back as 'idle' with no
// detail rather than a guess.

const MAX_DETAIL_LENGTH = 160;

// Shown in the footer while Claude is working on a turn. A narrow pane cuts
// the footer short ("esc to …").
const WORKING_RE = /\besc to (?:interrupt\b|[a-z]*…)/i;

// The spinner with its running time, e.g. "✶ Churning… (10m 55s · ↓ 52k tokens)".
// Other footer items can push "esc to interrupt" off the screen; this line
// stays. It sits just above the input box, under it a tip or a short task list.
const RUNNING_SPINNER_RE = /^\s*[✻✽✶✳✢·*]\s+\S.*… \((?:\d+[hms]\s?)+(?:·|\))/;
const SPINNER_REACH = 14;

function looksBusy(text) {
  if (WORKING_RE.test(text)) return true;
  return text.split('\n').filter((l) => l.trim()).slice(-SPINNER_REACH).some((l) => RUNNING_SPINNER_RE.test(l));
}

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

const RULE_RE = /^─{10,}/;
const MAX_FOOTER_LINES = 6;

// True when Claude's input box is on screen: a line starting with ❯ under a
// horizontal rule, closed by another rule near the bottom.
function showsInputBox(filled) {
  const close = filled.findLastIndex((l) => RULE_RE.test(l));
  if (close < 0 || filled.length - 1 - close > MAX_FOOTER_LINES) return false;
  const open = filled.slice(0, close).findLastIndex((l) => RULE_RE.test(l));
  return open >= 0 && (filled[open + 1] || '').startsWith('❯');
}

// Whether text that reads like a dialog can be one. A dialog replaces the
// input box and the working footer, so with either on screen the match comes
// from the conversation itself, such as a reply asking "Do you want to proceed?".
function canShowDialog(text) {
  if (typeof text !== 'string') return false;
  const filled = text.split('\n').filter((l) => l.trim());
  return !WORKING_RE.test(filled.slice(-MAX_FOOTER_LINES).join('\n')) && !showsInputBox(filled);
}

// `dialogs: false` skips the search for dialogs (see canShowDialog).
function parsePane(text, { dialogs = true } = {}) {
  if (typeof text !== 'string' || text.length === 0) return { state: 'idle', detail: null, done_at: null, plan: null };
  const lines = text.split('\n');
  const plan = parsePlan(text);

  if (dialogs && NEEDS_INPUT_RES.some((re) => re.test(text))) {
    const question = lines.find((l) => NEEDS_INPUT_RES.some((re) => re.test(l)) && !/^\s*❯\s*1\./.test(l));
    return { state: 'needs_input', detail: question ? cleanLine(question) : null, done_at: null, plan };
  }

  if (looksBusy(text)) {
    // The newest spinner line is the one nearest the bottom.
    const spinner = [...lines].reverse().map((l) => l.match(SPINNER_RE)).find((m) => m && !DONE_RE.test(m[1]));
    return { state: 'working', detail: spinner ? cleanLine(spinner[1]) : null, done_at: null, plan };
  }

  const doneLine = [...lines].reverse().find((l) => DONE_RE.test(l));
  return { state: 'idle', detail: null, done_at: doneLine ? doneLine.match(DONE_RE)[1] : null, plan };
}

const PREVIEW_LINES = 30;
const MAX_PREVIEW_LINE = 300;

// The bottom of the pane for display: control and bidi characters removed,
// spacing kept so the layout still lines up, trailing blank lines dropped.
function previewLines(text) {
  if (typeof text !== 'string') return [];
  const lines = text.split('\n').map((l) => l
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/\t/g, '  ')
    .trimEnd()
    .slice(0, MAX_PREVIEW_LINE));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.slice(-PREVIEW_LINES);
}

// eslint-disable-next-line no-control-regex -- matching terminal escapes is the point
const SGR_RE = /\u001b\[([0-9;]*)m/g;
const PROMPT_RE = /^\s*❯(?:\s|$)/;

// Whether text is dim after an SGR sequence's parameters. 38 and 48 take
// colour arguments, which are skipped so that colour 2 is not read as dim.
function applySgr(dim, params) {
  const codes = params === '' ? [0] : params.split(';').map(Number);
  for (let i = 0; i < codes.length; i += 1) {
    const c = codes[i];
    if (c === 38 || c === 48) i += codes[i + 1] === 5 ? 2 : 4;
    else if (c === 0 || c === 22) dim = false;
    else if (c === 2) dim = true;
  }
  return dim;
}

// The input box is closed off by a horizontal rule.
const BOX_BORDER_RE = /^\s*[─━╌]{3,}/;

// Whether a line has visible text that is not dimmed, and the dim state it
// ends in, since the capture carries attributes over to the next line.
function scanLine(line, startDim) {
  let dim = startDim;
  let last = 0;
  let typed = false;
  for (const m of line.matchAll(SGR_RE)) {
    if (/\S/.test(line.slice(last, m.index)) && !dim) typed = true;
    dim = applySgr(dim, m[1]);
    last = m.index + m[0].length;
  }
  if (/\S/.test(line.slice(last)) && !dim) typed = true;
  return { typed, dim };
}

// What the input box holds: 'empty', 'draft' (text someone typed and has not
// sent) or 'missing' when no input box is on screen. Takes the pane captured
// with escapes (capture-pane -e): Claude Code draws its suggested next prompt
// in the same box, dimmed, and only the dimming tells a suggestion apart from
// a draft.
function inputState(ansiText) {
  if (typeof ansiText !== 'string' || !ansiText) return 'missing';
  const lines = ansiText.split('\n');
  let i = lines.length - 1;
  while (i >= 0 && !PROMPT_RE.test(lines[i].replace(SGR_RE, ''))) i -= 1;
  if (i < 0) return 'missing';
  let { typed, dim } = scanLine(lines[i].slice(lines[i].indexOf('❯') + 1), false);
  // A draft can start with an empty line, so read down to the box's border.
  for (i += 1; !typed; i += 1) {
    if (i >= lines.length) return 'missing';
    if (BOX_BORDER_RE.test(lines[i].replace(SGR_RE, ''))) return 'empty';
    ({ typed, dim } = scanLine(lines[i], dim));
  }
  return 'draft';
}

function hasDraft(ansiText) {
  return inputState(ansiText) === 'draft';
}

module.exports = { MAX_DETAIL_LENGTH, PREVIEW_LINES, canShowDialog, hasDraft, inputState, parsePane, previewLines };
