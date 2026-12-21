#!/usr/bin/env node
'use strict';

// Claude Code hook: tells ccfleet on this machine what a session is doing.
// Reads the hook's JSON from stdin and forwards only the fields below, so
// prompts, replies and tool input never leave this process. It prints
// nothing and always exits 0, because output or an error code could change
// what Claude does. It gives up after a second when ccfleet does not answer.

const fs = require('fs');
const http = require('http');
const path = require('path');

const DEADLINE_MS = 1000;
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_ENDPOINT_BYTES = 1024;
const TEXT_FIELDS = ['hook_event_name', 'session_id', 'cwd'];
const CODE_FIELDS = ['source', 'reason', 'error', 'notification_type'];
const QUESTION_TOOLS = ['AskUserQuestion', 'ExitPlanMode'];

const quit = () => process.exit(0);
process.on('uncaughtException', quit);
process.on('unhandledRejection', quit);
setTimeout(quit, DEADLINE_MS);

// ccfleet compares real paths. A folder that is gone is sent as it was given.
function realPath(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function pick(input) {
  // Claude runs internal agents for its own features and reports their end
  // with an empty type.
  if (input.hook_event_name === 'SubagentStop' && !input.agent_type) return null;
  // Hooks run in the background and can overtake each other; the start time
  // lets ccfleet put them in order.
  const out = { pid: process.ppid, sent_at: Math.round(performance.timeOrigin) };
  for (const f of TEXT_FIELDS) out[f] = input[f];
  out.cwd = realPath(input.cwd);
  for (const f of CODE_FIELDS) if (typeof input[f] === 'string') out[f] = input[f].slice(0, 64);
  if (QUESTION_TOOLS.includes(input.tool_name)) out.tool_name = input.tool_name;
  if (Array.isArray(input.background_tasks) && input.background_tasks.length) out.background = true;
  return out;
}

function readEndpoint(stateDir) {
  const fd = fs.openSync(path.join(stateDir, 'hook-endpoint.json'), 'r');
  const buffer = Buffer.alloc(MAX_ENDPOINT_BYTES);
  const { port, token } = JSON.parse(buffer.toString('utf8', 0, fs.readSync(fd, buffer)));
  return { port, token };
}

function send(payload, { port, token }) {
  const body = JSON.stringify(payload);
  const req = http.request({
    host: '127.0.0.1',
    port,
    path: '/api/hooks/claude',
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  }, quit);
  req.on('error', quit);
  req.end(body);
}

const [flag, stateDir] = process.argv.slice(2);
if (flag !== '--state-dir' || !stateDir) quit();

const chunks = [];
let size = 0;
process.stdin.on('data', (chunk) => {
  size += chunk.length;
  if (size > MAX_INPUT_BYTES) quit();
  chunks.push(chunk);
});
process.stdin.on('error', quit);
process.stdin.on('end', () => {
  const payload = pick(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  if (payload) send(payload, readEndpoint(stateDir));
  else quit();
});
