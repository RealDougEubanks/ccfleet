'use strict';

// Event types, reason codes and the mapping from Claude Code hook payloads.
// Hook names and fields follow https://code.claude.com/docs/en/hooks. Only
// the fields listed here are accepted: no prompt, reply or tool input text.

const { z } = require('zod');
const { isValidProjectKey } = require('./roots');

const HOOK_TYPES = [
  'session_started', 'turn_started', 'needs_input', 'turn_finished',
  'subagent_started', 'subagent_stopped', 'session_ended',
];
const FLEET_TYPES = [
  'session_created', 'session_killed', 'session_restarted', 'session_reloaded',
  'schedule_run', 'project_renamed', 'input_received',
];
const EVENT_TYPES = [...HOOK_TYPES, ...FLEET_TYPES];

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REASON_RE = /^[a-z0-9_]{1,40}$/;
const MAX_CWD_LENGTH = 4096;

const START_SOURCES = ['startup', 'resume', 'clear', 'compact', 'fork'];
const END_REASONS = ['clear', 'resume', 'logout', 'prompt_input_exit'];
const FAILURES = [
  'rate_limit', 'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'billing_error',
  'invalid_request', 'model_not_found', 'server_error', 'max_output_tokens', 'cloud_credential_error',
];
// Notification types that mean Claude waits for the user. idle_prompt is left
// out: it only says that a finished turn has had no answer for a minute.
const INPUT_NOTIFICATIONS = {
  permission_prompt: 'permission',
  elicitation_dialog: 'elicitation',
  elicitation_url_dialog: 'elicitation',
  quota_auto_resume_stale: 'quota_reset',
};
const QUESTION_TOOLS = { AskUserQuestion: 'question', ExitPlanMode: 'plan_approval' };

const oneOf = (list, value) => (list.includes(value) ? value : 'other');

// hook_event_name -> (payload) => { type, reason }, or null to ignore it.
const HOOK_EVENTS = {
  SessionStart: (p) => ({ type: 'session_started', reason: oneOf(START_SOURCES, p.source) }),
  UserPromptSubmit: () => ({ type: 'turn_started', reason: null }),
  PermissionRequest: (p) => ({
    type: 'needs_input',
    reason: Object.hasOwn(QUESTION_TOOLS, p.tool_name ?? '') ? QUESTION_TOOLS[p.tool_name] : 'permission',
  }),
  Notification: (p) => (Object.hasOwn(INPUT_NOTIFICATIONS, p.notification_type ?? '')
    ? { type: 'needs_input', reason: INPUT_NOTIFICATIONS[p.notification_type] }
    : null),
  Stop: (p) => ({ type: 'turn_finished', reason: p.background ? 'background_running' : 'completed' }),
  StopFailure: (p) => ({ type: 'turn_finished', reason: FAILURES.includes(p.error) ? p.error : 'error' }),
  Interrupt: () => ({ type: 'turn_finished', reason: 'interrupted' }),
  SubagentStart: () => ({ type: 'subagent_started', reason: null }),
  SubagentStop: () => ({ type: 'subagent_stopped', reason: null }),
  SessionEnd: (p) => ({ type: 'session_ended', reason: oneOf(END_REASONS, p.reason) }),
};

const code = z.string().max(64).optional();

const hookPayloadSchema = z.object({
  hook_event_name: z.enum(Object.keys(HOOK_EVENTS)),
  session_id: z.string().regex(SESSION_ID_RE),
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  cwd: z.string().min(1).max(MAX_CWD_LENGTH).regex(/^\/[^\u0000-\u001f]*$/),
  pid: z.number().int().min(2).max(2 ** 31 - 1).optional(),
  sent_at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  source: code,
  reason: code,
  error: code,
  notification_type: code,
  tool_name: z.enum(Object.keys(QUESTION_TOOLS)).optional(),
  background: z.boolean().optional(),
}).strict();

const projectKeyField = z.string().max(96).refine(isValidProjectKey);

// A stored event. Null fields are left out of the file.
const eventSchema = z.object({
  id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  at: z.iso.datetime(),
  type: z.enum(EVENT_TYPES),
  source: z.enum(['hook', 'ccfleet']),
  project: projectKeyField,
  claude_session_id: z.string().regex(SESSION_ID_RE).optional(),
  reason: z.string().regex(REASON_RE).optional(),
  previous_project: projectKeyField.optional(),
}).strict();

function mapHookPayload(payload) {
  const map = Object.hasOwn(HOOK_EVENTS, payload.hook_event_name) ? HOOK_EVENTS[payload.hook_event_name] : null;
  return typeof map === 'function' ? map(payload) : null;
}

module.exports = {
  EVENT_TYPES, FLEET_TYPES, HOOK_TYPES, INPUT_NOTIFICATIONS, SESSION_ID_RE, eventSchema, hookPayloadSchema, mapHookPayload, projectKeyField,
};
