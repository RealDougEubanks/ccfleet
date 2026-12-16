'use strict';

const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { randomBytes } = require('crypto');
const { codedError } = require('./stateDir');

const TRUST_FILE_NAME = '.claude.json';

const REMOTE_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const MODEL_RE = /^[a-zA-Z0-9._-]+$/;
const EFFORTS = ['low', 'medium', 'high', 'highest'];
const VALID_EFFORTS = new Set(EFFORTS);
const MAX_MODEL_LENGTH = 64;

function encodeProjectPath(projectDir) {
  // Mirror claude CLI's on-disk encoding: every character other than a
  // letter or digit becomes `-` (`/`, `.`, and `_` included). A mismatch
  // makes history detection fail silently and sessions resume blank.
  return projectDir.replace(/[^a-zA-Z0-9]/g, '-');
}

// Claude keys history and trust by its working directory with symlinks
// resolved. A root reached through a symlink (~/git on another disk) must be
// looked up by that real path, or trust is written where Claude never reads it.
// `project` comes from roots.resolveProject, which already confines it to its
// root; repeated here next to the filesystem access it protects.
async function claudePath(project) {
  const dir = path.resolve(project.dir);
  if (!dir.startsWith(path.resolve(project.root.path) + path.sep)) throw codedError('INVALID_PROJECT', 'invalid project name');
  try {
    return await fs.realpath(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return dir;
    throw err;
  }
}

// Both functions below take the path from claudePath.
async function hasExistingSession(projectDir) {
  const encoded = encodeProjectPath(projectDir);
  const dir = path.join(os.homedir(), '.claude', 'projects', encoded);
  try {
    const entries = await fs.readdir(dir);
    return entries.some((f) => f.endsWith('.jsonl'));
  } catch {
    return false;
  }
}

function buildRemoteControlName(originProjectName) {
  if (!REMOTE_NAME_RE.test(originProjectName)) {
    throw codedError('INVALID_REMOTE_CONTROL_NAME', `unsafe remote-control name: ${originProjectName}`);
  }
  const prefix = process.env.REMOTE_CONTROL_PREFIX || os.hostname();
  // Validate the prefix regardless of source — os.hostname() can contain
  // characters (spaces, colons on some systems) that would inject shell words.
  if (!REMOTE_NAME_RE.test(prefix)) {
    throw codedError('INVALID_REMOTE_CONTROL_NAME', `unsafe remote-control prefix: ${prefix} — set REMOTE_CONTROL_PREFIX to a safe value`);
  }
  return `${prefix}-${originProjectName}`;
}

const DEFAULT_MODEL = 'claude-sonnet-4-6';
const DEFAULT_EFFORT = 'medium';

function globalClaudeSettings() {
  return {
    model: process.env.CLAUDE_MODEL || DEFAULT_MODEL,
    effort: process.env.CLAUDE_EFFORT || DEFAULT_EFFORT,
    skip_permissions: process.env.CLAUDE_SKIP_PERMISSIONS === 'true',
  };
}

// `overrides` holds per-project values; any key it leaves out falls back to
// the global env setting.
function buildClaudeCommand({ remoteControlName, continueExisting, overrides = {} }) {
  // Validate the full name — the previous strip-regex only checked the suffix,
  // which allowed a malformed prefix to bypass the check.
  if (!REMOTE_NAME_RE.test(remoteControlName)) {
    throw codedError('INVALID_REMOTE_CONTROL_NAME', 'invalid remote-control name');
  }

  const { model, effort, skip_permissions: skipPermissions } = { ...globalClaudeSettings(), ...overrides };

  if (typeof model !== 'string' || model.length > MAX_MODEL_LENGTH || !MODEL_RE.test(model)) {
    throw codedError('INVALID_SETTINGS', `invalid model "${model}": check CLAUDE_MODEL in .env and the project and root Settings`);
  }
  if (!VALID_EFFORTS.has(effort)) {
    throw codedError('INVALID_SETTINGS', `invalid effort "${effort}" (must be low, medium, high, or highest): check CLAUDE_EFFORT in .env and the project and root Settings`);
  }

  // Return an array so callers own the join strategy. tmux executes the
  // joined string via sh -c, but every element here is validated against a
  // strict allow-list ([a-zA-Z0-9._-]) so no shell metacharacters are present.
  return [
    'claude',
    ...(skipPermissions === true ? ['--dangerously-skip-permissions'] : []),
    ...(continueExisting ? ['--continue'] : []),
    '--model', model,
    '--effort', effort,
    '--remote-control', remoteControlName,
  ];
}

async function ensureProjectTrusted(projectDir) {
  const trustFile = path.join(os.homedir(), TRUST_FILE_NAME);

  let config = {};
  try {
    const raw = await fs.readFile(trustFile, 'utf8');
    config = JSON.parse(raw);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // Malformed JSON or unreadable file — do not clobber. Caller can fall
      // back to manual approval.
      const wrapped = new Error(`cannot read ${trustFile}: ${err.code || err.message}`);
      wrapped.cause = err;
      throw wrapped;
    }
  }

  if (!config.projects || typeof config.projects !== 'object') {
    config.projects = {};
  }

  const existing = config.projects[projectDir];
  if (existing && existing.hasTrustDialogAccepted === true) {
    return false;
  }

  config.projects[projectDir] = {
    ...(existing || {}),
    hasTrustDialogAccepted: true,
  };

  const tmp = `${trustFile}.ccfleet.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  await fs.rename(tmp, trustFile);
  return true;
}

module.exports = {
  EFFORTS,
  MAX_MODEL_LENGTH,
  MODEL_RE,
  buildClaudeCommand,
  buildRemoteControlName,
  claudePath,
  encodeProjectPath,
  ensureProjectTrusted,
  globalClaudeSettings,
  hasExistingSession,
};
