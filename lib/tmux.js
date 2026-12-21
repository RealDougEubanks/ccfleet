'use strict';

const { execFile } = require('child_process');
const { isValidSessionName } = require('./sanitize');
const { resolveProjectIdentity } = require('./git');
const {
  buildClaudeCommand,
  buildRemoteControlName,
  claudePath,
  ensureProjectTrusted,
  hasExistingSession,
} = require('./claude');
const { getSettings } = require('./projectSettings');
const { getRootOverrides } = require('./rootSettings');
const { codedError } = require('./stateDir');

const EXEC_TIMEOUT_MS = 5000;
const SHELL_COMMANDS = new Set(['zsh', 'bash', 'fish', 'sh', '-zsh', '-bash']);
const ACTIVE_COMMANDS = new Set(['claude', 'node']);

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: EXEC_TIMEOUT_MS }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function classify(currentCommand) {
  if (!currentCommand) return 'unknown';
  if (ACTIVE_COMMANDS.has(currentCommand)) return 'active';
  if (SHELL_COMMANDS.has(currentCommand)) return 'idle';
  return 'unknown';
}

async function listSessions() {
  let stdout;
  try {
    const res = await run('tmux', [
      'list-sessions',
      '-F',
      '#{session_name}|#{session_created}|#{pane_current_command}|#{window_activity}|#{pane_pid}',
    ]);
    stdout = res.stdout;
  } catch (err) {
    // tmux exits non-zero with "no server running" when no sessions exist.
    const msg = (err.stderr || err.message || '').toLowerCase();
    if (msg.includes('no server running') || msg.includes('no sessions') || msg.includes('no such file or directory') || msg.includes('error connecting')) {
      return [];
    }
    throw err;
  }

  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const sessions = [];
  for (const line of lines) {
    const [sessionName, createdUnix, currentCommand, activityUnix, panePidText] = line.split('|');
    if (!isValidSessionName(sessionName)) continue;
    const startedAt = new Date(Number(createdUnix) * 1000).toISOString();
    const activity = Number(activityUnix);
    const pid = Number(panePidText);
    sessions.push({
      session_name: sessionName,
      project_name: sessionName,
      started_at: startedAt,
      current_command: currentCommand || '',
      status: classify(currentCommand),
      last_activity_at: Number.isFinite(activity) && activity > 0 ? new Date(activity * 1000).toISOString() : null,
      pane_pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    });
  }
  return sessions;
}

async function getSession(sessionName) {
  if (!isValidSessionName(sessionName)) return null;
  const sessions = await listSessions();
  return sessions.find((s) => s.session_name === sessionName) || null;
}

async function sessionExists(sessionName) {
  if (!isValidSessionName(sessionName)) return false;
  try {
    await run('tmux', ['has-session', '-t', `=${sessionName}`]);
    return true;
  } catch {
    return false;
  }
}

// Root defaults first, then the project's own overrides on top.
async function effectiveOverrides(project) {
  return { ...(await getRootOverrides(project.root.key)), ...(await getSettings(project.key)) };
}

// Two roots can hold repos with the same origin name, so non-default roots
// add their key to keep Remote Control names apart.
// A name set in the project's settings is used as given.
async function remoteControlNameFor(project) {
  const custom = (await getSettings(project.key)).remote_control_name;
  if (custom) return buildRemoteControlName(custom);
  const origin = await resolveProjectIdentity(project.dir);
  return buildRemoteControlName(project.root.isDefault ? origin : `${project.root.key}-${origin}`);
}

// `project` comes from roots.resolveProject, which has already validated the
// root, the name, and that the directory sits directly inside the root.
async function createSession(project) {
  const { sessionName, dir: cwd } = project;
  if (!isValidSessionName(sessionName)) {
    const err = new Error('invalid session name');
    err.code = 'INVALID_SESSION';
    throw err;
  }

  if (await sessionExists(sessionName)) {
    const err = new Error(`session ${sessionName} already exists`);
    err.code = 'SESSION_EXISTS';
    throw err;
  }

  const remoteControlName = await remoteControlNameFor(project);
  const realDir = await claudePath(project);
  const continueExisting = await hasExistingSession(realDir);
  const overrides = await effectiveOverrides(project);
  const trustGranted = await ensureProjectTrusted(realDir);
  const claudeArgs = buildClaudeCommand({ remoteControlName, continueExisting, overrides });

  await run('tmux', [
    'new-session',
    '-d',
    '-s',
    sessionName,
    '-c',
    cwd,
    claudeArgs.join(' '),
  ]);
  return { sessionName, remoteControlName, continueExisting, trustGranted, overrides };
}

async function killSession(sessionName) {
  if (!isValidSessionName(sessionName)) {
    const err = new Error('invalid session name');
    err.code = 'INVALID_SESSION';
    throw err;
  }
  if (!(await sessionExists(sessionName))) {
    const err = new Error(`session ${sessionName} not found`);
    err.code = 'SESSION_NOT_FOUND';
    throw err;
  }
  await run('tmux', ['kill-session', '-t', `=${sessionName}`]);
}

async function reloadSession(project) {
  const { sessionName } = project;
  if (!isValidSessionName(sessionName)) {
    const err = new Error('invalid session name');
    err.code = 'INVALID_SESSION';
    throw err;
  }
  if (!(await sessionExists(sessionName))) {
    const err = new Error(`session ${sessionName} not found`);
    err.code = 'SESSION_NOT_FOUND';
    throw err;
  }
  const remoteControlName = await remoteControlNameFor(project);
  const overrides = await effectiveOverrides(project);
  // Always use --continue: if a session exists, conversation history is present.
  const claudeArgs = buildClaudeCommand({ remoteControlName, continueExisting: true, overrides });
  // respawn-pane -k kills the running process and starts a fresh one in the
  // same pane/window, preserving the tmux session and its cwd. The trailing
  // colon makes it a pane target; a bare =name is refused with "can't find pane".
  await run('tmux', ['respawn-pane', '-k', '-t', `=${sessionName}:`, claudeArgs.join(' ')]);
}

const CAPTURE_LINES = 40;

// The visible bottom of a session's pane as plain text (no escape codes).
// With escapes, colours and dimming are kept (capture-pane -e).
async function capturePane(sessionName, { escapes = false } = {}) {
  if (!isValidSessionName(sessionName)) throw codedError('INVALID_SESSION', 'invalid session name');
  const { stdout } = await run('tmux', ['capture-pane', '-p', '-J', ...(escapes ? ['-e'] : []), '-t', `=${sessionName}:`, '-S', `-${CAPTURE_LINES}`]);
  return stdout;
}

// PID of the process running in the session's pane (the shell or claude).
async function panePid(sessionName) {
  if (!isValidSessionName(sessionName)) throw codedError('INVALID_SESSION', 'invalid session name');
  const { stdout } = await run('tmux', ['display-message', '-p', '-t', `=${sessionName}:`, '#{pane_pid}']);
  const pid = Number(stdout.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

const PIECE_LENGTH = 500;
const PIECE_PAUSE_MS = 20;

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Splits text for typing without cutting a surrogate pair in two.
function pieces(text) {
  const out = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + PIECE_LENGTH, text.length);
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end -= 1;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

// Types one line into the session's pane and presses Enter. -l sends the
// text literally, so nothing in it is read as a tmux key name.
async function sendPrompt(sessionName, text) {
  if (!isValidSessionName(sessionName)) throw codedError('INVALID_SESSION', 'invalid session name');
  if (typeof text !== 'string' || !text || /[\n\r]/.test(text)) throw codedError('INVALID_PROMPT', 'prompt must be one non-empty line');
  const target = `=${sessionName}:`;
  // Claude Code takes a burst of about 800 characters or more for a paste,
  // splits long ones into several and drops repeated ones.
  // After a backslash, Enter would add a line instead of submitting.
  for (const piece of pieces(text.endsWith('\\') ? `${text} ` : text)) {
    // tmux reads a ; at the end of an argument as its command separator.
    await run('tmux', ['send-keys', '-t', target, '-l', '--', piece.replace(/;$/, '\\;')]);
    await pause(PIECE_PAUSE_MS);
  }
  // A short pause makes Enter arrive as its own keypress and submit.
  await pause(300);
  await run('tmux', ['send-keys', '-t', target, 'Enter']);
}

async function tmuxAvailable() {
  await run('tmux', ['-V']);
}

module.exports = {
  capturePane,
  classify,
  createSession,
  effectiveOverrides,
  getSession,
  killSession,
  listSessions,
  panePid,
  reloadSession,
  remoteControlNameFor,
  sendPrompt,
  sessionExists,
  tmuxAvailable,
};
