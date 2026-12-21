'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { eventSchema, hookPayloadSchema, mapHookPayload } = require('../lib/eventSchema');

const base = { session_id: 'abc-123', cwd: '/w/app' };
const map = (fields) => {
  const parsed = hookPayloadSchema.parse({ ...base, ...fields });
  return mapHookPayload(parsed);
};

test('each Claude Code hook maps to an event type and reason', () => {
  const cases = [
    [{ hook_event_name: 'SessionStart', source: 'resume' }, 'session_started', 'resume'],
    [{ hook_event_name: 'UserPromptSubmit' }, 'turn_started', null],
    [{ hook_event_name: 'PermissionRequest' }, 'needs_input', 'permission'],
    [{ hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion' }, 'needs_input', 'question'],
    [{ hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode' }, 'needs_input', 'plan_approval'],
    [{ hook_event_name: 'Notification', notification_type: 'elicitation_dialog' }, 'needs_input', 'elicitation'],
    [{ hook_event_name: 'Stop' }, 'turn_finished', 'completed'],
    [{ hook_event_name: 'Stop', background: true }, 'turn_finished', 'background_running'],
    [{ hook_event_name: 'StopFailure', error: 'rate_limit' }, 'turn_finished', 'rate_limit'],
    [{ hook_event_name: 'Interrupt', source: 'user', reason: 'stop' }, 'turn_finished', 'interrupted'],
    [{ hook_event_name: 'SubagentStart' }, 'subagent_started', null],
    [{ hook_event_name: 'SubagentStop' }, 'subagent_stopped', null],
    [{ hook_event_name: 'SessionEnd', reason: 'logout' }, 'session_ended', 'logout'],
  ];
  for (const [fields, type, reason] of cases) assert.deepEqual(map(fields), { type, reason }, JSON.stringify(fields));
});

test('values Claude Code adds later become a generic reason', () => {
  assert.equal(map({ hook_event_name: 'SessionStart', source: 'brand_new' }).reason, 'other');
  assert.equal(map({ hook_event_name: 'StopFailure', error: 'brand_new' }).reason, 'error');
  assert.equal(map({ hook_event_name: 'SessionEnd' }).reason, 'other');
});

test('notifications that do not wait for the user are ignored', () => {
  for (const type of ['idle_prompt', 'auth_success', 'constructor', undefined]) {
    assert.equal(map({ hook_event_name: 'Notification', notification_type: type }), null);
  }
});

test('hook payloads with bad, oversized or extra fields are refused', () => {
  const ok = { ...base, hook_event_name: 'Stop' };
  assert.equal(hookPayloadSchema.safeParse(ok).success, true);
  const bad = [
    { hook_event_name: 'PreToolUse' },
    { hook_event_name: '__proto__' },
    { session_id: 'a'.repeat(65) },
    { session_id: '../x' },
    { cwd: 'relative' },
    { cwd: `/${'a'.repeat(4096)}` },
    { cwd: '/a\nb' },
    { pid: 1 },
    { pid: 1.5 },
    { pid: '12' },
    { sent_at: -1 },
    { reason: 'r'.repeat(65) },
    { tool_name: 'Bash' },
    { prompt: 'text that must never be accepted' },
    { last_assistant_message: 'nor this' },
  ];
  for (const fields of bad) assert.equal(hookPayloadSchema.safeParse({ ...ok, ...fields }).success, false, JSON.stringify(fields).slice(0, 80));
});

test('stored events accept only known types and bounded codes', () => {
  const ok = { id: 1, at: '2026-01-01T00:00:00.000Z', type: 'turn_started', source: 'hook', project: 'work/api' };
  assert.equal(eventSchema.safeParse(ok).success, true);
  for (const fields of [{ type: 'nope' }, { reason: 'Free text' }, { reason: 'a'.repeat(41) }, { project: '../x' }, { at: 'yesterday' }, { id: 0 }, { extra: 1 }]) {
    assert.equal(eventSchema.safeParse({ ...ok, ...fields }).success, false, JSON.stringify(fields));
  }
});
