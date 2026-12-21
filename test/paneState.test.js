'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MAX_DETAIL_LENGTH, canShowDialog, hasDraft, inputState, parsePane } = require('../lib/paneState');

const RULE = '────────────────────────────────────────';
const PLAN = { five_hour_pct: null, seven_day_pct: 10 };
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';

function pane(...body) {
  return [...body, RULE, '❯ ', RULE, '  Opus 5.5 · 7d 10%', FOOTER].join('\n');
}

test('parsePane reports a fresh session as idle with no detail', () => {
  assert.deepEqual(parsePane(pane('  https://claude.ai/code/session_abc')), { state: 'idle', detail: null, done_at: null, plan: PLAN });
});

test('parsePane reports a finished turn as idle with the time it finished', () => {
  const result = parsePane(pane('✻ Brewed for 6m 37s · done 5:21 PM', '  new task? /clear to save 159k tokens'));
  assert.deepEqual(result, { state: 'idle', detail: null, done_at: '5:21 PM', plan: PLAN });
});

test('parsePane reports a working session and the spinner line', () => {
  const text = [
    '⏺ Running the test suite',
    '✻ Churning… (2m 3s · ↓ 1.2k tokens)',
    RULE, '❯ ', RULE,
    '  Opus 5.5 · 5h 5% · 7d 13%',
    `${FOOTER} · esc to interrupt`,
  ].join('\n');
  assert.deepEqual(parsePane(text), {
    state: 'working', detail: 'Churning… (2m 3s · ↓ 1.2k tokens)', done_at: null, plan: { five_hour_pct: 5, seven_day_pct: 13 },
  });
});

test('parsePane ignores an old done line while working', () => {
  const text = ['✻ Cooked for 38s · done 1:49 AM', `${FOOTER} · esc to interrupt`].join('\n');
  assert.deepEqual(parsePane(text), { state: 'working', detail: null, done_at: null, plan: null });
});

test('parsePane reports permission prompts as needing input', () => {
  const text = [
    '⏺ Bash(git push origin main)',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. Yes, and don\'t ask again for git push commands',
    '   3. No, and tell Claude what to do differently (esc)',
  ].join('\n');
  assert.deepEqual(parsePane(text), { state: 'needs_input', detail: 'Do you want to proceed?', done_at: null, plan: null });
});

test('parsePane reports plan approval and multiple-choice questions as needing input', () => {
  assert.equal(parsePane('Would you like to proceed?\n ❯ 1. Yes, and auto-accept edits').state, 'needs_input');
  assert.equal(parsePane('Which snapshot?\n ❯ a\n   b\nEnter to select · ↑/↓ to navigate · Esc to cancel').state, 'needs_input');
});

test('parsePane prefers needs input over working when both show', () => {
  assert.equal(parsePane(`Do you want to make this edit to app.js?\n${FOOTER} · esc to interrupt`).state, 'needs_input');
});

test('parsePane handles empty and non-string input', () => {
  for (const bad of ['', null, undefined, 42, {}]) {
    assert.deepEqual(parsePane(bad), { state: 'idle', detail: null, done_at: null, plan: null });
  }
});

test('parsePane strips control characters and bounds the detail length', () => {
  const noisy = `✻ Working\u001b[31m on\u0007 it\u202e ${'x'.repeat(400)}\n${FOOTER} · esc to interrupt`;
  const { detail } = parsePane(noisy);
  assert.ok(detail.length <= MAX_DETAIL_LENGTH);
  assert.ok(detail.endsWith('…'));
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  assert.doesNotMatch(detail, /[\u0000-\u001f\u007f\u202e]/);
});

test('parsePane reads plan usage from the status line when it is shown', () => {
  assert.deepEqual(parsePane(pane('✻ Brewed for 1s · done 5:21 PM')).plan, { five_hour_pct: null, seven_day_pct: 10 });
  assert.equal(parsePane('  Opus 5.5\n' + FOOTER).plan, null);
  assert.deepEqual(parsePane('  Opus 5.5 · 5h 250% · 7d 3%').plan, { five_hour_pct: 100, seven_day_pct: 3 });
});

test('parsePane reports startup dialogs as needing input', () => {
  const trust = ' Quick safety check: Is this a project you created or one you trust?\n ❯ No, exit\n   Yes, I trust this folder\n Enter to confirm · Esc to cancel';
  assert.equal(parsePane(trust).state, 'needs_input');
  const notice = '  Autocompact now defaults to 400k tokens\n  ❯ Apply (all models)\n    Keep 1M\n  ↑/↓ to choose · Esc to close';
  assert.equal(parsePane(notice).state, 'needs_input');
});

test('previewLines keeps spacing, strips control characters and drops trailing blanks', () => {
  const { previewLines, PREVIEW_LINES } = require('../lib/paneState');
  assert.deepEqual(previewLines('a\u0007b\tc  \n  ‮indented\n\n\n'), ['ab  c', '  indented']);
  const many = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
  const out = previewLines(many);
  assert.equal(out.length, PREVIEW_LINES);
  assert.equal(out.at(-1), 'line 49');
  assert.equal(previewLines('x'.repeat(1000))[0].length, 300);
  assert.deepEqual(previewLines(null), []);
});

// Input box lines as tmux capture-pane -e returns them.
const BOX_RULE = '\u001b[38;5;244m' + '─'.repeat(40) + '\u001b[39m';
const box = (input) => ['  done 9:14 AM', BOX_RULE, input, BOX_RULE, '  \u001b[38;5;246mOpus 5.5\u001b[39m'].join('\n');

test('hasDraft is false for an empty input box', () => {
  assert.equal(hasDraft(box('\u001b[39m❯ ')), false);
  assert.equal(hasDraft(box('❯ ')), false);
  assert.equal(hasDraft(box('❯')), false);
});

test('hasDraft is false for the dimmed suggested prompt', () => {
  assert.equal(hasDraft(box('\u001b[39m❯ \u001b[2mYes, start the Dec 4 answers\u001b[0m')), false);
  assert.equal(hasDraft(box('❯ \u001b[0;2mTry "create a util"\u001b[22m')), false);
});

test('hasDraft is true for typed text', () => {
  assert.equal(hasDraft(box('\u001b[39m❯ hello draft')), true);
  assert.equal(hasDraft(box('❯ \u001b[1mbold\u001b[0m')), true);
  // Colour 2 is not dim.
  assert.equal(hasDraft(box('❯ \u001b[38;5;2mgreen text')), true);
  assert.equal(hasDraft(box('❯ \u001b[38;2;1;2;3mtruecolour')), true);
});

test('hasDraft is true for typed text after a suggestion ends', () => {
  assert.equal(hasDraft(box('❯ \u001b[2mghost\u001b[0m typed')), true);
});

test('hasDraft reads the input box, not earlier prompts in the transcript', () => {
  const pane = ['❯ an earlier prompt', '⏺ reply', box('❯ ')].join('\n');
  assert.equal(hasDraft(pane), false);
});

test('hasDraft is false for empty, non-string or promptless input', () => {
  assert.equal(hasDraft(''), false);
  assert.equal(hasDraft(null), false);
  assert.equal(hasDraft(42), false);
  assert.equal(hasDraft('just output\nno prompt'), false);
});

test('parsePane reads a footer cut short by a narrow pane as working', () => {
  for (const cut of ['esc to …', 'esc to inter…']) {
    assert.equal(parsePane(`✻ Cooked for 5m · done 1:42 PM\n${FOOTER} · a plan · ${cut}`).state, 'working', cut);
  }
});

test('inputState tells an empty box, a draft and no box apart', () => {
  assert.equal(inputState(box('❯ ')), 'empty');
  assert.equal(inputState(box('❯ \u001b[2mTry this\u001b[0m')), 'empty');
  assert.equal(inputState(box('❯ \u001b[2ma suggestion that\n  wraps\u001b[0m')), 'empty');
  assert.equal(inputState(box('❯ typed')), 'draft');
  assert.equal(inputState(box('❯ \n  typed on the second line')), 'draft');
  assert.equal(inputState('just output'), 'missing');
  assert.equal(inputState('❯ \nno border below'), 'draft');
  assert.equal(inputState('❯ '), 'missing');
  assert.equal(inputState(null), 'missing');
});

test('canShowDialog tells a dialog from a reply that asks a question', () => {
  const question = '⏺ Done. Do you want to proceed with more?';
  assert.equal(canShowDialog(pane(question)), false);
  assert.equal(canShowDialog([question, RULE, '❯ a draft', '  second line', RULE, FOOTER].join('\n')), false);
  assert.equal(canShowDialog([question, 'narrow pane', `${FOOTER} · esc to interrupt`].join('\n')), false);
  // A dialog takes the place of the input box, whatever was said before it.
  const dialog = [' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' esc to cancel'];
  assert.equal(canShowDialog([question, RULE, ...dialog].join('\n')), true);
  assert.equal(canShowDialog(['the footer says "esc to interrupt"', ...Array(6).fill('text'), RULE, ...dialog].join('\n')), true);
  assert.equal(canShowDialog([RULE, '❯ old box', RULE, ...Array(7).fill('text'), ...dialog].join('\n')), true);
  assert.equal(canShowDialog(null), false);
});

test('parsePane can leave dialogs out of consideration', () => {
  const text = pane('⏺ Do you want to proceed?', '✻ Brewed for 1s · done 5:21 PM');
  assert.equal(parsePane(text).state, 'needs_input');
  const { state, done_at: doneAt } = parsePane(text, { dialogs: false });
  assert.deepEqual([state, doneAt], ['idle', '5:21 PM']);
});

test('parsePane sees work from the spinner when the footer has no room for "esc to interrupt"', () => {
  const rule = '─'.repeat(60);
  const screen = (spinner) => [
    '⏺ Running the tests', spinner, '  ⎿  Tip: Use /btw to ask a side question', rule, '❯ ', rule,
    '  Opus 5.6 · 5h 9% · 7d 2%', '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ⧉ a long artifact title ·',
  ].join('\n');
  for (const spinner of ['✶ Bloviating… (10m 55s · ↓ 52.6k tokens)', '· Thinking… (4s)', '✻ Fixing the parser… (1h 2m 3s · ↑ 9 tokens)']) {
    const pane = parsePane(screen(spinner));
    assert.equal(pane.state, 'working', spinner);
    assert.ok(pane.detail, spinner);
  }
  assert.equal(parsePane(screen('✻ Brewed for 6m 37s · done 5:21 PM')).state, 'idle');
  assert.equal(parsePane(screen('* a list item… (see above)')).state, 'idle');
});

test('parsePane ignores a spinner line far up in the conversation', () => {
  const text = ['✶ Bloviating… (10s)', ...Array.from({ length: 20 }, (_, i) => `line ${i}`), '─'.repeat(60), '❯ ', '─'.repeat(60)].join('\n');
  assert.equal(parsePane(text).state, 'idle');
});
