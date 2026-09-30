'use strict';

require('dotenv').config();

const { execFile } = require('child_process');
const { promisify } = require('util');
const { randomBytes } = require('crypto');
const fs = require('fs/promises');
const os = require('os');

const execFileAsync = promisify(execFile);
const express = require('express');
const helmet = require('helmet');
const pinoHttp = require('pino-http');
const rateLimit = require('express-rate-limit');
const path = require('path');
const { z } = require('zod');

const logger = require('./lib/logger');
const { buildAuth } = require('./lib/auth');
const { listProjects, projectExists } = require('./lib/projects');
const tmux = require('./lib/tmux');
const health = require('./lib/health');
const autostart = require('./lib/autostart');
const projectSettings = require('./lib/projectSettings');
const repos = require('./lib/repos');
const { globalClaudeSettings } = require('./lib/claude');
const { isValidSessionName, isValidProjectName, toSessionName } = require('./lib/sanitize');

const PORT = Number(process.env.PORT || 3001);
const REMOTE_NAME_RE = /^[a-zA-Z0-9._-]+$/;

function getGitRoot() { return process.env.GIT_ROOT; }

// ---- startup validation ----

if (!getGitRoot()) {
  logger.error('GIT_ROOT must be set');
  process.exit(1);
}

const configuredPrefix = process.env.REMOTE_CONTROL_PREFIX;
if (configuredPrefix !== undefined && !REMOTE_NAME_RE.test(configuredPrefix)) {
  logger.error({ REMOTE_CONTROL_PREFIX: configuredPrefix }, 'REMOTE_CONTROL_PREFIX contains unsafe characters — must match [a-zA-Z0-9._-]+');
  process.exit(1);
}

// ---- global crash handlers ----

process.on('unhandledRejection', (reason) => {
  logger.fatal({ event: 'unhandled_rejection', reason: String(reason) }, 'unhandled promise rejection — exiting');
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  logger.fatal({ event: 'uncaught_exception', err: err.message, stack: err.stack }, 'uncaught exception — exiting');
  process.exit(1);
});

// ---- mutable config — updated by POST /api/system/reload ----

const RELOADABLE_KEYS = ['GIT_ROOT', 'TTYD_URL', 'REMOTE_CONTROL_URL', 'LOG_LEVEL'];

function reloadConfig() {
  require('dotenv').config({ override: true });
  logger.level = process.env.LOG_LEVEL || 'info';
  const updated = RELOADABLE_KEYS.filter((k) => process.env[k] !== undefined);
  logger.info({ event: 'config_reload', updated }, 'config reloaded');
  return updated;
}

// ---- express setup ----

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback');

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameSrc: ["'none'"],
      // Transport encryption is handled externally (Cloudflare Tunnel / VPN).
      // Disable upgrade-insecure-requests so the browser doesn't silently
      // rewrite sub-resource requests to HTTPS on plain-HTTP deployments.
      upgradeInsecureRequests: null,
    },
  },
  hsts: false,
}));

app.use(pinoHttp({ logger, customLogLevel: (req, res, err) => {
  if (err || res.statusCode >= 500) return 'error';
  if (res.statusCode >= 400) return 'warn';
  return 'info';
}}));

// 64kb accommodates .env files; all routes enforce tighter limits via Zod schemas.
app.use(express.json({ limit: '64kb' }));

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
});

// ---- health: unauthenticated, before rate limit ----

app.get('/healthz', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ status: 'ok' });
});

app.get('/readyz', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    await tmux.tmuxAvailable();
    res.json({ status: 'ok' });
  } catch {
    res.status(503).json({ status: 'fail', reason: 'tmux unavailable' });
  }
});

app.get('/health', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const checks = await health.runChecks(getGitRoot());
  const status = health.overallStatus(checks);
  res.status(status === 'fail' ? 503 : 200).json({
    status,
    checks,
    checked_at: new Date().toISOString(),
  });
});

// ---- rate limit + optional auth ----

app.use(apiLimiter);

const authMiddleware = buildAuth();
if (authMiddleware) {
  app.use(authMiddleware);
  logger.info({ event: 'auth_mode', mode: 'basic' }, 'basic auth enabled');
} else {
  logger.warn({ event: 'auth_mode', mode: 'none' }, 'basic auth is DISABLED — all API routes are unauthenticated; ensure Cloudflare Access or equivalent is enforced at the network layer');
}

app.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

// ---- CSRF guard for mutating system endpoints ----
// Requires Content-Type: application/json so that cross-origin form POSTs
// (which arrive as application/x-www-form-urlencoded) are rejected at the
// middleware layer before any handler runs.

function requireJson(req, res, next) {
  if (!req.is('application/json')) {
    return res.status(415).json({ error: 'Content-Type must be application/json' });
  }
  next();
}

// ---- schemas ----

const createSessionSchema = z.object({
  project_name: z.string().min(1).max(64),
}).strict();

const updateEnvSchema = z.object({
  content: z.string().max(65536),
}).strict();

const setAutostartSchema = z.object({
  enabled: z.boolean(),
}).strict();

const createProjectSchema = z.object({
  name: z.string().min(1).max(64),
}).strict();

const cloneProjectSchema = z.object({
  url: z.string().min(1).max(repos.MAX_URL_LENGTH + 64),
  name: z.string().max(64).optional(),
}).strict();

const STATE_FILE_ERRORS = new Set([
  'AUTOSTART_FILE_INVALID', 'AUTOSTART_FILE_UNREADABLE',
  'SETTINGS_FILE_INVALID', 'SETTINGS_FILE_UNREADABLE',
  'INVALID_STATE_DIR',
]);

function stateFileError(res, err) {
  logger.error({ event: 'state_file_error', code: err.code, err: err.message }, 'ccfleet state file unavailable');
  return res.status(500).json({ error: 'a ccfleet state file is unreadable or invalid — see the ccfleet log', code: err.code });
}

// ---- API routes ----

const SAFE_URL_RE = /^https?:\/\//i;

app.get('/api/config', (_req, res) => {
  const rawRemote = process.env.REMOTE_CONTROL_URL || 'https://claude.ai/code';
  const rawTtyd = process.env.TTYD_URL || '';
  if (!SAFE_URL_RE.test(rawRemote)) {
    logger.error({ event: 'config_error', field: 'REMOTE_CONTROL_URL' }, 'REMOTE_CONTROL_URL must start with http:// or https://');
    return res.status(500).json({ error: 'server misconfiguration: invalid REMOTE_CONTROL_URL' });
  }
  res.json({
    remote_control_url: rawRemote,
    ttyd_url: SAFE_URL_RE.test(rawTtyd) ? rawTtyd : '',
  });
});

app.get('/api/projects', async (_req, res, next) => {
  try {
    const projects = (await listProjects(getGitRoot())).filter((p) => !repos.isCloning(p.name));
    res.json({ projects });
  } catch (err) {
    next(err);
  }
});

app.get('/api/sessions', async (_req, res, next) => {
  try {
    const [allSessions, projects] = await Promise.all([
      tmux.listSessions(),
      listProjects(getGitRoot()),
    ]);
    // Index by session_name so we can restore the real directory name.
    // listSessions() sets project_name = session_name (dots replaced with
    // underscores), which breaks .env lookups for directories like
    // PropagateHosting.com whose session name is PropagateHosting_com.
    const projectBySession = new Map(projects.map((p) => [p.session_name, p]));
    const sessions = allSessions
      .filter((s) => projectBySession.has(s.session_name))
      .map((s) => ({ ...s, project_name: projectBySession.get(s.session_name).name }));
    res.json({ sessions });
  } catch (err) {
    next(err);
  }
});

app.post('/api/sessions', async (req, res, next) => {
  try {
    const parsed = createSessionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid request body' });
    }
    const { project_name: projectName } = parsed.data;

    if (!isValidProjectName(projectName)) {
      return res.status(400).json({ error: 'invalid project name' });
    }
    if (!(await projectExists(getGitRoot(), projectName))) {
      return res.status(404).json({ error: 'project not found' });
    }
    if (repos.isCloning(projectName)) {
      return res.status(409).json({ error: 'project is still cloning' });
    }

    try {
      const result = await tmux.createSession(getGitRoot(), projectName);
      const session = await tmux.getSession(result.sessionName);
      logger.info({
        event: 'session_created',
        session_name: result.sessionName,
        remote_control_name: result.remoteControlName,
        continued: result.continueExisting,
        trust_granted: result.trustGranted,
        overrides: result.overrides,
      }, 'session created');
      return res.status(201).json(session);
    } catch (err) {
      if (err.code === 'SESSION_EXISTS') {
        return res.status(409).json({ error: 'session already exists' });
      }
      if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

app.delete('/api/sessions/:session_name', async (req, res, next) => {
  try {
    const { session_name: sessionName } = req.params;
    if (!isValidSessionName(sessionName)) {
      return res.status(400).json({ error: 'invalid session name' });
    }
    try {
      await tmux.killSession(sessionName);
      logger.info({ event: 'session_killed', session_name: sessionName }, 'session killed');
      return res.status(204).end();
    } catch (err) {
      if (err.code === 'SESSION_NOT_FOUND') {
        return res.status(404).json({ error: 'session not found' });
      }
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

app.get('/api/status/:session_name', async (req, res, next) => {
  try {
    const { session_name: sessionName } = req.params;
    if (!isValidSessionName(sessionName)) {
      return res.status(400).json({ error: 'invalid session name' });
    }
    const session = await tmux.getSession(sessionName);
    if (!session) return res.status(404).json({ error: 'session not found' });
    res.json({
      session_name: session.session_name,
      current_command: session.current_command,
      status: session.status,
    });
  } catch (err) {
    next(err);
  }
});

// ---- project .env editor ----

const GITIGNORE_MAX_BYTES = 1024 * 1024; // 1 MB — a larger .gitignore is almost certainly not a real one

async function ensureEnvIgnored(gitignorePath) {
  let existing = '';
  try {
    existing = await fs.readFile(gitignorePath, 'utf8');
    if (existing.length > GITIGNORE_MAX_BYTES) return; // too large to be a real .gitignore; skip safely
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  // Check whether any line already covers .env (exact, prefixed, or glob).
  const lines = existing.split('\n');
  const alreadyCovered = lines.some((l) => /^(\*\.env|\/?.env)$/.test(l.trim()));
  if (alreadyCovered) return;
  const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  await fs.appendFile(gitignorePath, `${separator}.env\n`);
}

app.get('/api/projects/:project_name/env', async (req, res, next) => {
  try {
    const { project_name: projectName } = req.params;
    if (!isValidProjectName(projectName)) {
      return res.status(400).json({ error: 'invalid project name' });
    }
    const gitRoot = getGitRoot();
    const projectDir = path.join(gitRoot, projectName);
    if (!path.resolve(projectDir).startsWith(path.resolve(gitRoot) + path.sep)) {
      return res.status(400).json({ error: 'invalid project name' });
    }
    if (!(await projectExists(gitRoot, projectName))) {
      return res.status(404).json({ error: 'project not found' });
    }
    const envPath = path.join(projectDir, '.env');
    try {
      // Use a single file handle so stat and read operate on the same inode,
      // eliminating the TOCTOU window between the size check and the read.
      const fh = await fs.open(envPath, 'r');
      try {
        const { size } = await fh.stat();
        if (size > 65536) {
          return res.status(422).json({ error: '.env file exceeds maximum size' });
        }
        const content = await fh.readFile({ encoding: 'utf8' });
        return res.json({ content, exists: true });
      } finally {
        await fh.close();
      }
    } catch (err) {
      if (err.code === 'ENOENT') return res.json({ content: '', exists: false });
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

app.put('/api/projects/:project_name/env', requireJson, async (req, res, next) => {
  try {
    const { project_name: projectName } = req.params;
    if (!isValidProjectName(projectName)) {
      return res.status(400).json({ error: 'invalid project name' });
    }
    const gitRoot = getGitRoot();
    const projectDir = path.join(gitRoot, projectName);
    if (!path.resolve(projectDir).startsWith(path.resolve(gitRoot) + path.sep)) {
      return res.status(400).json({ error: 'invalid project name' });
    }
    if (!(await projectExists(gitRoot, projectName))) {
      return res.status(404).json({ error: 'project not found' });
    }
    const parsed = updateEnvSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid request body' });
    }
    // Normalize line endings and strip null bytes.
    const content = parsed.data.content
      .split('\x00').join('')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');
    const envPath = path.join(projectDir, '.env');
    const tmp = `${envPath}.ccfleet.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmp, content, { mode: 0o600 });
      await fs.rename(tmp, envPath);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }

    // Ensure .env is in the project's .gitignore so it isn't accidentally committed.
    await ensureEnvIgnored(path.join(projectDir, '.gitignore'));

    logger.info({ event: 'env_updated', project: projectName }, '.env updated');
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.post('/api/projects/:project_name/sessions/reload', requireJson, async (req, res, next) => {
  try {
    const { project_name: projectName } = req.params;
    if (!isValidProjectName(projectName)) {
      return res.status(400).json({ error: 'invalid project name' });
    }
    if (!(await projectExists(getGitRoot(), projectName))) {
      return res.status(404).json({ error: 'project not found' });
    }
    const sessionName = toSessionName(projectName);
    await tmux.reloadSession(sessionName, getGitRoot(), projectName);
    logger.info({ event: 'session_reloaded', project: projectName }, 'session reloaded to apply updated env');
    res.json({ ok: true });
  } catch (err) {
    if (err.code === 'SESSION_NOT_FOUND') return res.status(404).json({ error: 'no active session for this project' });
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

// ---- autostart ----

app.get('/api/autostart', async (_req, res, next) => {
  try {
    const projects = await autostart.listAutostart();
    res.json({ projects, last_run: autostart.getLastRun() });
  } catch (err) {
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

app.put('/api/projects/:project_name/autostart', requireJson, async (req, res, next) => {
  try {
    const { project_name: projectName } = req.params;
    if (!isValidProjectName(projectName)) {
      return res.status(400).json({ error: 'invalid project name' });
    }
    const parsed = setAutostartSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid request body' });
    }
    const { enabled } = parsed.data;
    // Disabling a project that has since been deleted must still work, so
    // only enabling requires the directory to exist.
    if (enabled && !(await projectExists(getGitRoot(), projectName))) {
      return res.status(404).json({ error: 'project not found' });
    }
    const projects = await autostart.setAutostart(projectName, enabled);
    logger.info({ event: 'autostart_updated', project: projectName, enabled, ip: req.ip }, 'autostart setting changed');
    res.json({ project_name: projectName, enabled, projects });
  } catch (err) {
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    if (err.code === 'AUTOSTART_LIMIT') return res.status(422).json({ error: err.message });
    next(err);
  }
});

// ---- per-project claude settings ----

app.get('/api/settings', async (_req, res, next) => {
  try {
    res.json({ defaults: globalClaudeSettings(), projects: await projectSettings.listSettings() });
  } catch (err) {
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

app.put('/api/projects/:project_name/settings', requireJson, async (req, res, next) => {
  try {
    const { project_name: projectName } = req.params;
    if (!isValidProjectName(projectName)) {
      return res.status(400).json({ error: 'invalid project name' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const clearing = body.model === null && body.effort === null && body.skip_permissions === null;
    // Clearing the overrides of a deleted project must still work.
    if (!clearing && !(await projectExists(getGitRoot(), projectName))) {
      return res.status(404).json({ error: 'project not found' });
    }
    const overrides = await projectSettings.setSettings(projectName, body);
    const logFields = { event: 'settings_updated', project: projectName, overrides, ip: req.ip };
    if (overrides.skip_permissions === true) {
      logger.warn(logFields, 'project settings changed — permission prompts disabled for this project');
    } else {
      logger.info(logFields, 'project settings changed');
    }
    res.json({ project_name: projectName, overrides });
  } catch (err) {
    if (err.code === 'INVALID_SETTINGS' || err.code === 'INVALID_PROJECT') {
      return res.status(400).json({ error: err.message });
    }
    if (err.code === 'SETTINGS_LIMIT') return res.status(422).json({ error: err.message });
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

// ---- create and clone repos ----

// A new folder reuses a name that may have old autostart or settings entries
// from a deleted repo. Those belong to the old repo, so drop them first.
async function clearStaleState(projectName) {
  await autostart.setAutostart(projectName, false);
  await projectSettings.clearSettings(projectName);
}

function repoError(res, err) {
  if (err.code === 'INVALID_PROJECT' || err.code === 'INVALID_CLONE_URL') {
    return res.status(400).json({ error: err.message, code: err.code });
  }
  if (err.code === 'PROJECT_EXISTS') return res.status(409).json({ error: err.message, code: err.code });
  if (err.code === 'CLONE_LIMIT') return res.status(429).json({ error: err.message, code: err.code });
  if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
  return null;
}

app.post('/api/projects', requireJson, async (req, res, next) => {
  try {
    const parsed = createProjectSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid request body' });
    }
    const { name } = parsed.data;
    const target = await repos.reserveProjectDir(getGitRoot(), name);
    try {
      await clearStaleState(name);
      await repos.gitInit(target);
    } catch (err) {
      await repos.releaseProjectDir(target);
      throw err;
    }
    logger.info({ event: 'repo_created', project_name: name, ip: req.ip }, 'empty repo created');
    res.status(201).json({ project_name: name });
  } catch (err) {
    if (repoError(res, err)) return;
    next(err);
  }
});

app.post('/api/projects/clone', requireJson, async (req, res, next) => {
  try {
    const parsed = cloneProjectSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid request body' });
    }
    const job = await repos.startClone({
      gitRoot: getGitRoot(),
      url: parsed.data.url,
      name: parsed.data.name || undefined,
      logger,
      prepare: clearStaleState,
    });
    res.status(202).json(job);
  } catch (err) {
    if (err.code === 'INVALID_CLONE_URL') {
      logger.warn({ event: 'clone_url_rejected', reason: err.message, ip: req.ip }, 'clone URL rejected');
    }
    if (repoError(res, err)) return;
    next(err);
  }
});

app.get('/api/clones', (_req, res) => {
  res.json({ clones: repos.listClones() });
});

// ---- system resources ----

// On macOS, os.freemem() counts compressed pages at their pre-compression size,
// producing "used" figures that exceed physical RAM. vm_stat gives the real picture:
// wired (pinned kernel pages) + active (in-use app pages) + compressed (compressed
// in place by the compressor) is what is genuinely consuming physical RAM.
// Color coding uses the kernel's own pressure signal (0=normal, 1=warning, 2=critical)
// rather than a raw percentage, because macOS manages memory aggressively and a high
// percentage is normal — swap activity and kernel pressure are the real danger signs.
async function getMemStats() {
  const total = os.totalmem();

  if (process.platform === 'darwin') {
    try {
      const [{ stdout: vmOut }, { stdout: pressureOut }] = await Promise.all([
        execFileAsync('/usr/bin/vm_stat'),
        execFileAsync('/usr/sbin/sysctl', ['-n', 'vm.memory_pressure']),
      ]);
      const pageSize = parseInt(vmOut.match(/page size of (\d+)/)?.[1] || '16384', 10);
      const pages = (label) => {
        const m = vmOut.match(new RegExp(`${label}:\\s+(\\d+)`));
        return m ? parseInt(m[1], 10) * pageSize : 0;
      };
      const used = pages('Pages wired down') + pages('Pages active') + pages('Pages occupied by compressor');
      const pressure = parseInt(pressureOut.trim(), 10); // 0=normal 1=warning 2=critical
      return { used, total, pct: Math.round(used / total * 100), pressure };
    } catch {
      // fall through
    }
  }

  if (process.platform === 'linux') {
    try {
      // MemAvailable (not MemFree) includes reclaimable page cache — the accurate
      // "how much memory can a new process actually use" number on Linux.
      const meminfo = await fs.readFile('/proc/meminfo', 'utf8');
      const available = parseInt(meminfo.match(/MemAvailable:\s+(\d+)/)?.[1] || '0', 10) * 1024;
      const used = total - available;
      return { used, total, pct: Math.round(used / total * 100), pressure: null };
    } catch {
      // fall through
    }
  }

  // Windows and fallback: os.freemem() is accurate here.
  const used = total - os.freemem();
  return { used, total, pct: Math.round(used / total * 100), pressure: null };
}

app.get('/api/system/resources', async (_req, res, next) => {
  try {
    const cores = os.cpus().length;
    const load1 = os.loadavg()[0];

    const statfs = await fs.statfs(getGitRoot());
    const diskTotal = statfs.blocks * statfs.bsize;
    const diskUsed = (statfs.blocks - statfs.bavail) * statfs.bsize;

    const mem = await getMemStats();

    res.json({
      cpu: { pct: Math.min(100, Math.round(load1 / cores * 100)), load: parseFloat(load1.toFixed(2)), cores },
      mem,
      disk: { pct: Math.round(diskUsed / diskTotal * 100), used: diskUsed, total: diskTotal },
    });
  } catch (err) {
    next(err);
  }
});

// ---- system control ----

app.post('/api/system/reload', requireJson, (_req, res) => {
  const updated = reloadConfig();
  res.json({ reloaded: updated });
});

app.post('/api/system/restart', requireJson, (req, res) => {
  logger.info({ event: 'restart_requested', ip: req.ip }, 'ccfleet restart requested via API');
  res.status(202).json({ message: 'restarting' });
  setTimeout(() => process.exit(0), 400);
});

app.post('/api/system/ttyd/restart', requireJson, (req, res, next) => {
  execFile('pkill', ['-x', 'ttyd'], { timeout: 5000 }, (err) => {
    if (err && err.code !== 1) return next(err);
    logger.info({ event: 'ttyd_restart_requested', ip: req.ip }, 'ttyd restart requested via API');
    res.status(202).json({ message: 'ttyd restarting' });
  });
});

// ---- static frontend (after all API routes) ----

app.use(
  express.static(path.join(__dirname, 'public'), {
    setHeaders: (res) => {
      res.set('Cache-Control', 'no-cache');
    },
  }),
);

// ---- error handler ----

app.use((err, req, res, _next) => {
  logger.error({ event: 'request_error', err: err.message, code: err.code }, 'request failed');
  if (res.headersSent) return;
  res.status(500).json({ error: 'internal server error' });
});

if (require.main === module) {
  app.listen(PORT, () => {
    logger.info({ event: 'startup', port: PORT, git_root: getGitRoot() }, 'ccfleet listening');
    autostart.runAutostart({
      logger,
      projectExists: (name) => projectExists(getGitRoot(), name),
      createSession: (name) => tmux.createSession(getGitRoot(), name),
    });
  });
}

module.exports = app;
