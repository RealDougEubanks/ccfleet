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
const { listAllProjects, projectExists } = require('./lib/projects');
const tmux = require('./lib/tmux');
const { hasDraft, inputState, previewLines } = require('./lib/paneState');
const { createEventFeed } = require('./lib/eventFeed');
const { createOverview } = require('./lib/overview');
const { prStatuses } = require('./lib/prStatus');
const projectDetail = require('./lib/projectDetail');
const schedules = require('./lib/schedules');
const { createTasks } = require('./lib/tasks');
const { createSummary, summaryConfig } = require('./lib/summary');
const { createSummaryWriter } = require('./lib/summaryWriter');
const { recentTurns } = require('./lib/recentTurns');
const { createScheduler } = require('./lib/scheduler');
const { createDelivery } = require('./lib/promptDelivery');
const { createProjectStatus } = require('./lib/projectStatus');
const agentMessages = require('./lib/agentMessages');
const { createAgentMessaging } = require('./lib/agentMessaging');
const { createAgentRoutes, sendAgentError } = require('./lib/agentRoutes');
const { SENDER_HEADER, isAutomated, resolveSender } = require('./lib/agentSender');
const { historyDir } = require('./lib/transcript');
const { preflight, renameProject } = require('./lib/rename');
const sessionStop = require('./lib/sessionStop');
const { createWatchdog } = require('./lib/watchdog');
const { createPeers, parsePeersConfig } = require('./lib/peers');
const { repairWorktrees, resolveProjectIdentity } = require('./lib/git');
const health = require('./lib/health');
const autostart = require('./lib/autostart');
const projectSettings = require('./lib/projectSettings');
const rootSettings = require('./lib/rootSettings');
const {
  DEFAULT_ROOT_KEY, displayPath, getRoot, getRoots, isValidRootKey, parseProjectKey, parseRootsConfig, projectKey, resolveProject,
} = require('./lib/roots');
const { codedError, stateDir } = require('./lib/stateDir');
const repos = require('./lib/repos');
const { claudePath, globalClaudeSettings } = require('./lib/claude');
const { isValidSessionName, isValidProjectName } = require('./lib/sanitize');

const PORT = Number(process.env.PORT || 3001);
const REMOTE_NAME_RE = /^[a-zA-Z0-9._-]+$/;

// ---- startup validation ----

try {
  getRoots();
} catch (err) {
  logger.error({ event: 'config_error', code: err.code }, err.message);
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

// ---- event feed ----

let eventFeed;
try {
  eventFeed = createEventFeed({ logger, currentActivity: activityForEvent, onEvent: () => overview.changed() });
} catch (err) {
  logger.error({ event: 'config_error', code: err.code }, err.message);
  process.exit(1);
}

// What the session that sent a hook event is doing now, or null when its
// Claude is not in a tmux session.
async function activityForEvent(event) {
  const session = (await tmux.listSessions()).find((s) => eventFeed.isFrom(s, event));
  return session ? sessionActivity(session) : null;
}

// ---- mutable config — updated by POST /api/system/reload ----

const RELOADABLE_KEYS = ['GIT_ROOT', 'CCFLEET_ROOTS', 'CCFLEET_PEERS', 'CCFLEET_PEER_HEADERS', 'TTYD_URL', 'REMOTE_CONTROL_URL', 'LOG_LEVEL'];

// A bad root config in .env is rejected and the running roots are kept, so a
// typo cannot take every project off the dashboard.
function reloadConfig() {
  // Parse into a scratch object and validate before touching process.env, so
  // a rejected reload changes nothing.
  const { parsed = {}, error } = require('dotenv').config({ processEnv: {}, override: true });
  if (error && error.code !== 'ENOENT') throw error;
  const next = { ...process.env, ...parsed };
  try {
    parseRootsConfig({ gitRoot: next.GIT_ROOT || '', rootsSpec: next.CCFLEET_ROOTS || '' });
  } catch (err) {
    // parseRootsConfig only throws ROOTS_CONFIG_INVALID. Its message quotes
    // .env values, so nothing from the error is logged; the dashboard shows
    // the message from the 422 response.
    logger.error({ event: 'config_reload_rejected', code: 'ROOTS_CONFIG_INVALID' }, 'config reload rejected — nothing was changed');
    throw err;
  }
  try {
    parsePeersConfig(next.CCFLEET_PEERS || '', next.CCFLEET_PEER_HEADERS || '');
  } catch (err) {
    // The message can quote header values, so only the code is logged.
    logger.error({ event: 'config_reload_rejected', code: 'PEERS_INVALID' }, 'config reload rejected — nothing was changed');
    err.code = 'ROOTS_CONFIG_INVALID';
    throw err;
  }
  Object.assign(process.env, parsed);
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

// Claude Code hooks post here. It has its own loopback check, token, rate
// limit and body limit, so it sits ahead of the ones for the dashboard.
app.use('/api/hooks/claude', eventFeed.intake);

// 64kb accommodates .env files; all routes enforce tighter limits via Zod schemas.
app.use(express.json({ limit: '64kb' }));

// Each open dashboard polls about six endpoints every 5 seconds (~72
// requests a minute), so the default leaves room for several tabs.
const DEFAULT_RATE_LIMIT = 600;
const rawRateLimit = process.env.RATE_LIMIT_PER_MINUTE;
const rateLimitPerMinute = rawRateLimit === undefined || rawRateLimit === '' ? DEFAULT_RATE_LIMIT : Number(rawRateLimit);
if (!Number.isInteger(rateLimitPerMinute) || rateLimitPerMinute < 1 || rateLimitPerMinute > 100000) {
  logger.error({ event: 'config_error', field: 'RATE_LIMIT_PER_MINUTE' }, 'RATE_LIMIT_PER_MINUTE must be a whole number from 1 to 100000');
  process.exit(1);
}

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: rateLimitPerMinute,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, _next, options) => {
    logger.warn({ event: 'rate_limit_tripped', ip: req.ip, path: req.path, limit: options.max }, 'rate limit reached');
    res.status(options.statusCode).json({ error: 'too many requests — try again in a minute' });
  },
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
  const checks = await health.runChecks(getRoots());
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

const rootField = z.string().min(1).max(24).optional();

const createSessionSchema = z.object({
  project_name: z.string().min(1).max(64),
  root: rootField,
}).strict();

const updateEnvSchema = z.object({
  content: z.string().max(65536),
}).strict();

const setAutostartSchema = z.object({
  enabled: z.boolean(),
}).strict();

const createProjectSchema = z.object({
  name: z.string().min(1).max(64),
  root: rootField,
}).strict();

const renameProjectSchema = z.object({
  new_name: z.string().min(1).max(64),
  update_claude_name: z.boolean().optional(),
  stop_session: z.boolean().optional(),
}).strict();

const cloneProjectSchema = z.object({
  url: z.string().min(1).max(repos.MAX_URL_LENGTH + 64),
  name: z.string().max(64).optional(),
  root: rootField,
}).strict();

const STATE_FILE_ERRORS = new Set([
  'AUTOSTART_FILE_INVALID', 'AUTOSTART_FILE_UNREADABLE',
  'SETTINGS_FILE_INVALID', 'SETTINGS_FILE_UNREADABLE',
  'ROOTS_FILE_INVALID', 'ROOTS_FILE_UNREADABLE',
  'SCHEDULES_FILE_INVALID', 'SCHEDULES_FILE_UNREADABLE',
  'AGENT_MESSAGES_FILE_INVALID', 'AGENT_MESSAGES_FILE_UNREADABLE',
  'INVALID_STATE_DIR',
]);

// A session can't launch with these until the operator fixes the config.
const LAUNCH_CONFIG_ERRORS = new Set(['INVALID_SETTINGS', 'INVALID_REMOTE_CONTROL_NAME']);

function stateFileError(res, err) {
  logger.error({ event: 'state_file_error', code: err.code, err: err.message }, 'ccfleet state file unavailable');
  return res.status(500).json({ error: 'a ccfleet state file is unreadable or invalid — see the ccfleet log', code: err.code });
}

// ---- roots and project identity ----

const LOOKUP_ERRORS = {
  INVALID_PROJECT: { status: 400, message: 'invalid project name' },
  INVALID_ROOT: { status: 400, message: 'invalid root' },
  UNKNOWN_ROOT: { status: 404 },
  PROJECT_IS_ROOT: { status: 400 },
};

// Returns true when it sent a response for a root/project lookup error.
function sendLookupError(res, err) {
  const known = LOOKUP_ERRORS[err.code];
  if (!known) return false;
  res.status(known.status).json({ error: known.message || err.message, code: err.code });
  return true;
}

// Routes with :project_name take the root as ?root=<key>; it defaults to
// GIT_ROOT so clients written before roots existed keep working.
function queryRoot(req) {
  const { root } = req.query;
  if (root !== undefined && typeof root !== 'string') throw codedError('INVALID_ROOT', 'invalid root');
  return root;
}

function projectFromParams(req) {
  return resolveProject(queryRoot(req), req.params.project_name);
}

// Format checks only, for requests that must still work after a project or
// its root has been removed (turning autostart off, clearing settings).
function keyFromParams(req) {
  const rootKey = queryRoot(req) ?? DEFAULT_ROOT_KEY;
  if (!isValidRootKey(rootKey)) throw codedError('INVALID_ROOT', 'invalid root');
  if (!isValidProjectName(req.params.project_name)) throw codedError('INVALID_PROJECT', 'invalid project name');
  return projectKey(rootKey, req.params.project_name);
}

function rootOrThrow(rootKey) {
  const key = rootKey ?? DEFAULT_ROOT_KEY;
  if (!isValidRootKey(key)) throw codedError('INVALID_ROOT', 'invalid root');
  const root = getRoot(key);
  if (!root) {
    throw codedError('UNKNOWN_ROOT', rootKey === undefined ? 'root is required: no GIT_ROOT is configured' : `root "${key}" is not configured`);
  }
  return root;
}

function projectExistsOnDisk(project) {
  return projectExists(project.root.path, project.name);
}

// Refuses a project whose tmux session name another listed project also maps
// to, so starting or reloading one can never act on the other's session. The
// project itself need not be listed (a folder without .git, or one about to
// be created).
async function assertNoSessionClash(project) {
  const { projects } = await listAllProjects(getRoots());
  const other = projects.find((p) => p.key !== project.key && p.session_name === project.sessionName);
  if (other) {
    throw codedError('SESSION_NAME_CONFLICT', `"${other.key}" also maps to tmux session "${project.sessionName}"; rename one of the folders`);
  }
}

// Keys of projects being renamed; nothing may start a session for them.
const renaming = new Set();

// `via` says who asked: user, autostart, schedule or watchdog.
async function startProjectSession(project, via) {
  if (renaming.has(project.key)) throw codedError('PROJECT_BUSY', 'this project is being renamed');
  await assertNoSessionClash(project);
  const result = await tmux.createSession(project);
  eventFeed.record(via === 'watchdog' ? 'session_restarted' : 'session_created', project.key, { reason: via });
  return result;
}

// Checks a new repo name before any folder is made: it must not be, or hold,
// another root's folder, and its session name must be free.
async function assertCanCreate(rootKey, name) {
  await assertNoSessionClash(resolveProject(rootKey, name));
}

// ---- API routes ----

app.use('/api/events', eventFeed.api);

const SAFE_URL_RE = /^https?:\/\//i;
const ROOT_COLORS = 6;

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
    peers: currentPeers().length,
  });
});

app.get('/api/roots', async (_req, res, next) => {
  try {
    const stored = await rootSettings.listRootSettings();
    const roots = getRoots().map((r, i) => {
      const { display_name: displayName, ...overrides } = stored[r.key] || {};
      return {
        key: r.key,
        display_name: displayName || (r.isDefault ? 'Default' : r.key),
        path: displayPath(r.path),
        is_default: r.isDefault,
        color: i % ROOT_COLORS,
        overrides,
      };
    });
    res.json({ roots, defaults: globalClaudeSettings() });
  } catch (err) {
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

app.put('/api/roots/:root_key/settings', requireJson, async (req, res, next) => {
  try {
    const { root_key: rootKey } = req.params;
    if (!isValidRootKey(rootKey)) return res.status(400).json({ error: 'invalid root' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const clearing = ['display_name', 'model', 'effort', 'skip_permissions'].every((k) => body[k] === null);
    // Clearing settings of a root removed from .env must still work.
    if (!clearing && !getRoot(rootKey)) return res.status(404).json({ error: `root "${rootKey}" is not configured` });
    const saved = await rootSettings.setRootSettings(rootKey, body);
    const logFields = { event: 'root_settings_updated', root: rootKey, settings: saved, ip: req.ip };
    if (saved.skip_permissions === true) {
      logger.warn(logFields, 'root settings changed — permission prompts disabled for every project in this root');
    } else {
      logger.info(logFields, 'root settings changed');
    }
    res.json({ root: rootKey, settings: saved });
  } catch (err) {
    if (err.code === 'INVALID_SETTINGS' || err.code === 'INVALID_ROOT') return res.status(400).json({ error: err.message });
    if (err.code === 'SETTINGS_LIMIT') return res.status(422).json({ error: err.message });
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

app.get('/api/projects', async (_req, res, next) => {
  try {
    const roots = getRoots();
    const { projects, rootErrors } = await listAllProjects(roots);
    for (const { root, error } of rootErrors) {
      logger.warn({ event: 'root_unreadable', root, err: error.message }, 'a root could not be read');
    }
    if (rootErrors.length === roots.length) throw rootErrors[0].error;
    const alerts = await tasks.alerts();
    res.json({
      projects: projects.filter((p) => !repos.isCloning(p.key)).map((p) => ({ ...p, task_alert: alerts.get(p.key) ?? null })),
      root_errors: rootErrors.map((e) => e.root),
    });
  } catch (err) {
    next(err);
  }
});

function activityWithoutPane(state) {
  return { state, detail: null, done_at: null, source: 'pane', since: null, reason: null };
}

// What the session is doing, from its hooks and its pane. A pane that can't
// be read, or a session whose claude has exited to a shell, reports that plainly.
async function sessionActivity(session) {
  if (session.status !== 'active') return activityWithoutPane(session.status === 'idle' ? 'exited' : 'unknown');
  try {
    return eventFeed.activity(session, await tmux.capturePane(session.session_name));
  } catch (err) {
    logger.debug({ event: 'pane_capture_failed', session_name: session.session_name, code: err.code }, 'could not read session pane');
    return activityWithoutPane('unknown');
  }
}

// Every session with what it is doing now: those of listed projects, and
// Claude sessions started by hand in tmux.
async function fleetSessions() {
  const [allSessions, { projects }] = await Promise.all([
    tmux.listSessions(),
    listAllProjects(getRoots()),
  ]);
  // Index by session name to recover the real folder name and root:
  // PropagateHosting.com runs as PropagateHosting_com, and a project in
  // root "work" runs as work-<name>.
  const projectBySession = new Map();
  for (const p of projects) if (!projectBySession.has(p.session_name)) projectBySession.set(p.session_name, p);
  const sessions = allSessions
    .filter((s) => projectBySession.has(s.session_name))
    .map((s) => {
      const p = projectBySession.get(s.session_name);
      return { ...s, project_name: p.name, root: p.root, key: p.key, session_conflict: p.session_conflict };
    });
  // Claude sessions started by hand in tmux, not tied to a project.
  const others = allSessions
    .filter((s) => !projectBySession.has(s.session_name) && s.current_command === 'claude')
    .map((s) => ({ ...s, project_name: null, root: null }));
  await Promise.all([...sessions, ...others].map(async (s) => { s.activity = await sessionActivity(s); }));
  return { sessions, others };
}

app.get('/api/sessions', async (_req, res, next) => {
  try {
    const [{ sessions, others }, alerts] = await Promise.all([fleetSessions(), tasks.alerts()]);
    res.json({ sessions: sessions.map((s) => ({ ...s, task_alert: alerts.get(s.key) ?? null })), other_sessions: others });
  } catch (err) {
    next(err);
  }
});

// ---- scheduled tasks ----

const tasks = createTasks({ logger });

app.get('/api/tasks', async (_req, res, next) => {
  try {
    const [{ tasks: list, invalid }, { projects, rootErrors }] = await Promise.all([tasks.list(), listAllProjects(getRoots())]);
    const known = new Set(projects.map((p) => p.key));
    // A project in a root that can't be read now is not reported as gone.
    const unread = new Set(rootErrors.map((e) => e.root));
    res.json({
      tasks: list.map((t) => ({ ...t, project_found: known.has(t.project) || unread.has(parseProjectKey(t.project).rootKey) })),
      invalid,
    });
  } catch (err) {
    next(err);
  }
});

// ---- dashboard ----

const overview = createOverview({
  // Two projects that share a session name can't be told apart; leave both out.
  sessions: async () => (await fleetSessions()).sessions.filter((s) => !s.session_conflict),
  projectForKey,
  prStatuses,
  history: eventFeed.history,
  logger,
});

app.get('/api/overview', async (_req, res, next) => {
  try {
    res.json(await overview.lights());
  } catch (err) {
    next(err);
  }
});

app.get('/api/overview/today', async (_req, res, next) => {
  try {
    res.json(await overview.day());
  } catch (err) {
    next(err);
  }
});

// ---- overnight summary ----

let summary;
try {
  const config = summaryConfig();
  summary = createSummary({
    config,
    history: eventFeed.history,
    lights: overview.lights,
    recentTurns: async (key, from) => recentTurns(historyDir(await claudePath(projectForKey(key))), from),
    write: createSummaryWriter(config),
    logger,
  });
} catch (err) {
  logger.error({ event: 'config_error', code: err.code }, err.message);
  process.exit(1);
}

app.get('/api/summary', async (_req, res, next) => {
  try {
    res.json(await summary.status());
  } catch (err) {
    next(err);
  }
});

// Answers at once; the summary takes up to a few minutes.
app.post('/api/summary', requireJson, async (req, res, next) => {
  try {
    summary.request();
    logger.info({ event: 'summary_requested', ip: req.ip }, 'summary requested');
    res.status(202).json(await summary.status());
  } catch (err) {
    if (err.code === 'SUMMARY_TOO_SOON') return res.status(429).json({ error: err.message, code: err.code });
    next(err);
  }
});

app.post('/api/sessions', async (req, res, next) => {
  try {
    const parsed = createSessionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid request body' });
    }
    const project = resolveProject(parsed.data.root, parsed.data.project_name);
    if (!(await projectExistsOnDisk(project))) {
      return res.status(404).json({ error: 'project not found' });
    }
    if (repos.isCloning(project.key)) {
      return res.status(409).json({ error: 'project is still cloning' });
    }

    try {
      const result = await startProjectSession(project, 'user');
      watchdog.noteStarted(project.key);
      const session = await tmux.getSession(result.sessionName);
      logger.info({
        event: 'session_created',
        session_name: result.sessionName,
        root: project.root.key,
        remote_control_name: result.remoteControlName,
        continued: result.continueExisting,
        trust_granted: result.trustGranted,
        overrides: result.overrides,
      }, 'session created');
      return res.status(201).json({ ...session, project_name: project.name, root: project.root.key, key: project.key });
    } catch (err) {
      if (err.code === 'SESSION_EXISTS') {
        return res.status(409).json({ error: 'session already exists' });
      }
      if (err.code === 'SESSION_NAME_CONFLICT' || err.code === 'PROJECT_BUSY') return res.status(409).json({ error: err.message, code: err.code });
      if (LAUNCH_CONFIG_ERRORS.has(err.code)) return res.status(422).json({ error: err.message, code: err.code });
      if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
      throw err;
    }
  } catch (err) {
    if (sendLookupError(res, err)) return;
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
      // Mark it first so the watchdog never restarts a session the user stopped.
      const key = await projectKeyForSession(sessionName);
      if (key) watchdog.noteKilled(key);
      await tmux.killSession(sessionName);
      if (key) eventFeed.record('session_killed', key, { reason: 'user' });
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

// Everything the project detail page shows. Read-only: it never touches the
// session or the repo, and transcript text it returns is never logged.
app.get('/api/projects/:project_name/detail', async (req, res, next) => {
  try {
    const project = projectFromParams(req);
    if (!(await projectExistsOnDisk(project))) {
      return res.status(404).json({ error: 'project not found' });
    }
    const { projects } = await listAllProjects(getRoots());
    const listed = projects.find((p) => p.key === project.key);
    const conflict = Boolean(listed && listed.session_conflict);
    // A session name shared by two projects can't be attributed to this one.
    const session = await ownSession(project);
    let preview = null;
    if (session && session.status === 'active') {
      // One capture serves both the status and the preview.
      try {
        const pane = await tmux.capturePane(session.session_name);
        session.activity = eventFeed.activity(session, pane);
        preview = previewLines(pane);
      } catch (err) {
        logger.debug({ event: 'pane_capture_failed', session_name: session.session_name, code: err.code }, 'could not read session pane');
        session.activity = activityWithoutPane('unknown');
      }
    } else if (session) {
      session.activity = await sessionActivity(session);
    }
    const panePid = session && session.status === 'active'
      ? await tmux.panePid(project.sessionName).catch((err) => {
        logger.debug({ event: 'pane_pid_failed', session_name: project.sessionName, code: err.code }, 'could not read pane pid');
        return null;
      })
      : null;
    const [overrides, remoteControlName, detail, projectSchedules, allTasks, alerts] = await Promise.all([
      tmux.effectiveOverrides(project),
      tmux.remoteControlNameFor(project).catch(() => null),
      projectDetail.buildDetail(project, { sessionRunning: Boolean(session), panePid, logger }),
      schedules.listSchedules(project.key),
      tasks.list(),
      tasks.alerts(),
    ]);
    res.json({
      project: { name: project.name, root: project.root.key, key: project.key, session_name: project.sessionName, session_conflict: conflict, task_alert: alerts.get(project.key) ?? null },
      session,
      settings: { ...globalClaudeSettings(), ...overrides },
      overrides,
      remote_control_name: remoteControlName,
      schedules: projectSchedules,
      tasks: allTasks.tasks.filter((t) => t.project === project.key),
      watchdog: watchdog.status(project.key),
      ...detail,
      terminal_preview: preview,
      pull_requests: detail.conversation ? prStatuses(detail.conversation.pr_links.slice(-3).reverse(), logger) : [],
    });
  } catch (err) {
    if (sendLookupError(res, err)) return;
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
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
    const project = projectFromParams(req);
    if (!(await projectExistsOnDisk(project))) {
      return res.status(404).json({ error: 'project not found' });
    }
    // resolveProject already confines the folder to its root; repeated here
    // inline so the check sits next to the file access it protects.
    if (!path.resolve(project.dir).startsWith(path.resolve(project.root.path) + path.sep)) {
      return res.status(400).json({ error: 'invalid project name' });
    }
    const envPath = path.join(project.dir, '.env');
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
    if (sendLookupError(res, err)) return;
    next(err);
  }
});

app.put('/api/projects/:project_name/env', requireJson, async (req, res, next) => {
  try {
    const project = projectFromParams(req);
    if (!(await projectExistsOnDisk(project))) {
      return res.status(404).json({ error: 'project not found' });
    }
    // resolveProject already confines the folder to its root; repeated here
    // inline so the check sits next to the file access it protects.
    if (!path.resolve(project.dir).startsWith(path.resolve(project.root.path) + path.sep)) {
      return res.status(400).json({ error: 'invalid project name' });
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
    const envPath = path.join(project.dir, '.env');
    const tmp = `${envPath}.ccfleet.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmp, content, { mode: 0o600 });
      await fs.rename(tmp, envPath);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }

    // Ensure .env is in the project's .gitignore so it isn't accidentally committed.
    await ensureEnvIgnored(path.join(project.dir, '.gitignore'));

    logger.info({ event: 'env_updated', project: project.name, root: project.root.key }, '.env updated');
    res.json({ ok: true });
  } catch (err) {
    if (sendLookupError(res, err)) return;
    next(err);
  }
});

app.post('/api/projects/:project_name/sessions/reload', requireJson, async (req, res, next) => {
  try {
    const project = projectFromParams(req);
    if (!(await projectExistsOnDisk(project))) {
      return res.status(404).json({ error: 'project not found' });
    }
    if (renaming.has(project.key)) throw codedError('PROJECT_BUSY', 'this project is being renamed');
    await assertNoSessionClash(project);
    await tmux.reloadSession(project);
    eventFeed.record('session_reloaded', project.key, { reason: 'user' });
    logger.info({ event: 'session_reloaded', project: project.name, root: project.root.key }, 'session reloaded to apply updated env');
    res.json({ ok: true });
  } catch (err) {
    if (sendLookupError(res, err)) return;
    if (err.code === 'SESSION_NOT_FOUND') return res.status(404).json({ error: 'no active session for this project' });
    if (err.code === 'SESSION_NAME_CONFLICT' || err.code === 'PROJECT_BUSY') return res.status(409).json({ error: err.message, code: err.code });
    if (LAUNCH_CONFIG_ERRORS.has(err.code)) return res.status(422).json({ error: err.message, code: err.code });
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
    const key = keyFromParams(req);
    const parsed = setAutostartSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid request body' });
    }
    const { enabled } = parsed.data;
    // Disabling a project that has since been deleted must still work, so
    // only enabling requires the directory to exist.
    if (enabled && !(await projectExistsOnDisk(projectFromParams(req)))) {
      return res.status(404).json({ error: 'project not found' });
    }
    const projects = await autostart.setAutostart(key, enabled);
    logger.info({ event: 'autostart_updated', project: key, enabled, ip: req.ip }, 'autostart setting changed');
    res.json({ project_name: req.params.project_name, key, enabled, projects });
  } catch (err) {
    if (sendLookupError(res, err)) return;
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
    const key = keyFromParams(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const clearing = body.model === null && body.effort === null && body.skip_permissions === null;
    // Clearing the overrides of a deleted project must still work.
    if (!clearing && !(await projectExistsOnDisk(projectFromParams(req)))) {
      return res.status(404).json({ error: 'project not found' });
    }
    // Clearing counts too: the project may inherit "prompts off" from its root.
    const project = { key, root: { key: queryRoot(req) ?? DEFAULT_ROOT_KEY } };
    await agentMessaging.assertSettingsAllowed({ ...(await callerOf(req)), project, body });
    const overrides = await projectSettings.setSettings(key, body);
    const logFields = { event: 'settings_updated', project: key, overrides, ip: req.ip };
    if (overrides.skip_permissions === true) {
      logger.warn(logFields, 'project settings changed — permission prompts disabled for this project');
    } else {
      logger.info(logFields, 'project settings changed');
    }
    res.json({ project_name: req.params.project_name, key, overrides });
  } catch (err) {
    if (sendLookupError(res, err)) return;
    if (sendAgentError(res, err)) return;
    if (err.code === 'INVALID_SETTINGS') return res.status(400).json({ error: err.message });
    if (err.code === 'SETTINGS_LIMIT') return res.status(422).json({ error: err.message });
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});


// ---- other ccfleet hosts ----

let peersMemo = { raw: null, peers: [], error: null };

function currentPeers() {
  const raw = `${process.env.CCFLEET_PEERS || ''}\n${process.env.CCFLEET_PEER_HEADERS || ''}`;
  if (raw !== peersMemo.raw) {
    try {
      peersMemo = { raw, peers: parsePeersConfig(process.env.CCFLEET_PEERS || '', process.env.CCFLEET_PEER_HEADERS || ''), error: null };
    } catch (err) {
      logger.error({ event: 'peers_config_invalid', code: 'PEERS_INVALID' }, 'CCFLEET_PEERS or CCFLEET_PEER_HEADERS is invalid; no peers shown');
      peersMemo = { raw, peers: [], error: err.message };
    }
  }
  return peersMemo.peers;
}

const peers = createPeers(currentPeers, { logger });

app.get('/api/peers', async (_req, res, next) => {
  try {
    const list = await peers.list();
    res.json({ peers: list, config_error: peersMemo.error });
  } catch (err) {
    next(err);
  }
});

// ---- scheduled prompts ----

// The project's own session, or null when none is running or its name
// clashes with another project's.
async function ownSession(project) {
  const { projects } = await listAllProjects(getRoots());
  const listed = projects.find((p) => p.key === project.key);
  if (listed && listed.session_conflict) return null;
  return tmux.getSession(project.sessionName);
}

function projectForKey(key) {
  const parsed = parseProjectKey(key);
  if (!parsed) throw codedError('INVALID_PROJECT', 'invalid project key');
  return resolveProject(parsed.rootKey, parsed.name);
}

// One delivery for scheduled prompts and agents' prompts, so two can never
// be typed into a session at once.
const { deliver } = createDelivery({
  readActivity: sessionActivity,
  hasDraft: async (session) => hasDraft(await tmux.capturePane(session.session_name, { escapes: true })),
  sendPrompt: tmux.sendPrompt,
});

// ---- prompts between agents ----

const agentMessaging = createAgentMessaging({
  logger,
  projectSettings,
  resolveProject: projectForKey,
  getSession: ownSession,
  isBusy: (project) => renaming.has(project.key),
  deliver,
  readInput: async (session) => inputState(await tmux.capturePane(session.session_name, { escapes: true })),
  readStatus: createProjectStatus({
    getSession: ownSession,
    readActivity: sessionActivity,
    recordedStatus: async (session) => {
      const pid = await tmux.panePid(session.session_name).catch(() => null);
      return pid ? sessionStop.recordedStatus(pid) : null;
    },
  }),
  historyDir: async (project) => historyDir(await claudePath(project)),
  // With an override: what the project would do with that value stored.
  skipsPermissions: async (project, override) => {
    if (typeof override === 'boolean') return override;
    const layers = override === null ? await rootSettings.getRootOverrides(project.root.key) : await tmux.effectiveOverrides(project);
    return { ...globalClaudeSettings(), ...layers }.skip_permissions === true;
  },
});

const senderOf = (req) => resolveSender(req.get(SENDER_HEADER), { hostname: os.hostname(), projectKeyForSession });

async function callerOf(req) {
  return { automated: isAutomated(req), sender: await senderOf(req), ip: req.ip };
}

app.use('/api/v1', createAgentRoutes({
  messaging: agentMessaging,
  requireJson,
  projectFromParams,
  projectExistsOnDisk,
  senderOf,
  sendKnownError: (res, err) => {
    if (sendLookupError(res, err)) return true;
    if (!STATE_FILE_ERRORS.has(err.code)) return false;
    stateFileError(res, err);
    return true;
  },
}));

const scheduler = createScheduler({
  schedules,
  logger,
  resolveProject: projectForKey,
  getSession: ownSession,
  readActivity: sessionActivity,
  startSession: (project) => startProjectSession(project, 'schedule'),
  hasInputBox: async (session) => inputState(await tmux.capturePane(session.session_name, { escapes: true })) !== 'missing',
  deliver,
  checkAllowed: agentMessaging.assertScheduleAllowed,
  composeText: agentMessaging.composeScheduled,
  onRun: (key, result) => eventFeed.record('schedule_run', key, { reason: result }),
});


// ---- keep sessions running ----

// Project keys with a running session, skipping clashing session names.
async function runningProjectKeys() {
  const [sessions, { projects }] = await Promise.all([tmux.listSessions(), listAllProjects(getRoots())]);
  const live = new Set(sessions.map((x) => x.session_name));
  return new Set(projects.filter((p) => !p.session_conflict && live.has(p.session_name)).map((p) => p.key));
}

async function projectKeyForSession(sessionName) {
  const { projects } = await listAllProjects(getRoots());
  const p = projects.find((x) => x.session_name === sessionName && !x.session_conflict);
  return p ? p.key : null;
}

const watchdog = createWatchdog({
  logger,
  keepRunningKeys: async () => Object.entries(await projectSettings.listSettings()).filter(([, v]) => v.keep_running === true).map(([k]) => k),
  runningKeys: runningProjectKeys,
  startSession: (key) => startProjectSession(projectForKey(key), 'watchdog'),
});

const SCHEDULE_ERRORS = {
  INVALID_SCHEDULE: 400,
  SCHEDULE_NOT_FOUND: 404,
  SCHEDULE_LIMIT: 422,
};

function scheduleError(res, err) {
  if (sendAgentError(res, err)) return true;
  const status = SCHEDULE_ERRORS[err.code];
  if (!status) return false;
  res.status(status).json({ error: err.message, code: err.code });
  return true;
}

app.get('/api/schedules', async (_req, res, next) => {
  try {
    res.json({ schedules: await schedules.listSchedules() });
  } catch (err) {
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

app.get('/api/projects/:project_name/schedules', async (req, res, next) => {
  try {
    const key = keyFromParams(req);
    res.json({ schedules: await schedules.listSchedules(key) });
  } catch (err) {
    if (sendLookupError(res, err)) return;
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

app.post('/api/projects/:project_name/schedules', requireJson, async (req, res, next) => {
  try {
    const project = projectFromParams(req);
    if (!(await projectExistsOnDisk(project))) return res.status(404).json({ error: 'project not found' });
    const agent = await agentMessaging.scheduleAuthor({ ...(await callerOf(req)), project, body: req.body });
    const created = await schedules.createSchedule(project.key, req.body, { agent });
    scheduler.replan();
    logger.info({ event: 'schedule_created', schedule_id: created.id, project: project.key, cron: created.cron, start_if_stopped: created.start_if_stopped, wait_minutes: created.wait_minutes, ip: req.ip }, 'scheduled prompt created');
    res.status(201).json(created);
  } catch (err) {
    if (sendLookupError(res, err) || scheduleError(res, err)) return;
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

app.put('/api/projects/:project_name/schedules/:schedule_id', requireJson, async (req, res, next) => {
  try {
    const key = keyFromParams(req);
    const existing = (await schedules.listSchedules(key)).find((s) => s.id === req.params.schedule_id);
    const agent = await agentMessaging.scheduleAuthor({ ...(await callerOf(req)), project: { key }, body: req.body, existing });
    const updated = await schedules.updateSchedule(key, req.params.schedule_id, req.body, { agent });
    scheduler.replan();
    logger.info({ event: 'schedule_updated', schedule_id: updated.id, project: key, cron: updated.cron, enabled: updated.enabled, ip: req.ip }, 'scheduled prompt updated');
    res.json(updated);
  } catch (err) {
    if (sendLookupError(res, err) || scheduleError(res, err)) return;
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

app.delete('/api/projects/:project_name/schedules/:schedule_id', async (req, res, next) => {
  try {
    const key = keyFromParams(req);
    await schedules.deleteSchedule(key, req.params.schedule_id);
    scheduler.replan();
    logger.info({ event: 'schedule_deleted', schedule_id: req.params.schedule_id, project: key, ip: req.ip }, 'scheduled prompt deleted');
    res.status(204).end();
  } catch (err) {
    if (sendLookupError(res, err) || scheduleError(res, err)) return;
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

// Runs a schedule now with the same checks as a timed run.
app.post('/api/projects/:project_name/schedules/:schedule_id/run', requireJson, async (req, res, next) => {
  try {
    const key = keyFromParams(req);
    const s = await schedules.getSchedule(req.params.schedule_id);
    if (!s || s.project !== key) return res.status(404).json({ error: 'scheduled prompt not found' });
    logger.info({ event: 'schedule_run_requested', schedule_id: s.id, project: key, ip: req.ip }, 'scheduled prompt run requested');
    if (!s.wait_minutes) return res.json(await scheduler.runNow(s));
    // A run that may wait for the session can take hours; answer now. The
    // result is recorded on the schedule like a timed run, and runNow
    // catches its own errors.
    scheduler.runNow(s);
    res.status(202).json({ result: 'queued', error_code: null });
  } catch (err) {
    if (sendLookupError(res, err)) return;
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  }
});

// ---- rename a project ----

// Moves ccfleet's own state from one project key to another.
async function moveCcfleetState(oldKey, newKey) {
  await clearStaleState(newKey);
  if ((await autostart.listAutostart()).includes(oldKey)) {
    await autostart.setAutostart(newKey, true);
    await autostart.setAutostart(oldKey, false);
  }
  const settings = await projectSettings.getSettings(oldKey);
  if (Object.keys(settings).length) {
    await projectSettings.setSettings(newKey, {
      model: settings.model ?? null,
      effort: settings.effort ?? null,
      skip_permissions: settings.skip_permissions ?? null,
      remote_control_name: settings.remote_control_name ?? null,
      keep_running: settings.keep_running ?? null,
    });
    if (settings.agent_prompts) await projectSettings.setAgentPrompts(newKey, true);
    await projectSettings.clearSettings(oldKey);
  }
  await schedules.moveProject(oldKey, newKey);
  await agentMessages.moveProject(oldKey, newKey);
  scheduler.replan();
}

// Stops a session that has nothing to lose, and returns once claude is gone.
async function stopIdleSession(project) {
  const session = await ownSession(project);
  if (!session) throw codedError('PROJECT_BUSY', 'the session could not be matched to this project');
  const { state } = await sessionActivity(session);
  const pid = await tmux.panePid(project.sessionName);
  // In a container the pid belongs to the host, so claude's exit could not be
  // seen and its files might be moved while it still writes them.
  if (!pid || !sessionStop.isRunning(pid)) {
    throw codedError('SESSION_BUSY', 'not renamed: ccfleet cannot see the session\'s process, which is normal in Docker; stop the session first');
  }
  const reason = sessionStop.busyReason({
    state,
    recorded: await sessionStop.recordedStatus(pid),
    draft: state === 'idle' && hasDraft(await tmux.capturePane(project.sessionName, { escapes: true })),
  });
  if (reason) throw codedError('SESSION_BUSY', `not renamed: ${reason}`);
  // Mark it first so the watchdog does not bring it back under the old name.
  watchdog.noteKilled(project.key);
  await tmux.killSession(project.sessionName);
  eventFeed.record('session_killed', project.key, { reason: 'rename' });
  logger.info({ event: 'session_killed', session_name: project.sessionName, reason: 'rename' }, 'session stopped for a rename');
  if (pid && !(await sessionStop.waitForExit(pid))) {
    throw codedError('SESSION_STOP_TIMEOUT', 'not renamed: the session was stopped but claude is still shutting down; try again in a moment, then start the session');
  }
}

// Starts a session stopped for a rename. Skips startProjectSession, which
// refuses while the rename lock is held.
async function restartAfterRename(project) {
  try {
    await tmux.createSession(project);
    eventFeed.record('session_created', project.key, { reason: 'rename' });
    watchdog.noteStarted(project.key);
    logger.info({ event: 'session_created', session_name: project.sessionName, root: project.root.key, reason: 'rename' }, 'session started again after a rename');
    return true;
  } catch (err) {
    logger.error({ event: 'rename_restart_failed', project: project.key, code: err.code }, 'could not start the session again after a rename');
    return false;
  }
}

const RENAME_ERRORS = {
  RENAME_INVALID: 400,
  RENAME_TARGET_EXISTS: 409,
  RENAME_HISTORY_EXISTS: 409,
  PROJECT_BUSY: 409,
  SESSION_RUNNING: 409,
  SESSION_BUSY: 409,
  SESSION_STOP_TIMEOUT: 503,
  SESSION_NAME_CONFLICT: 409,
  PROJECT_NOT_FOUND: 404,
};

app.post('/api/projects/:project_name/rename', requireJson, async (req, res, next) => {
  let lockedKeys = [];
  try {
    const parsed = renameProjectSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid request body' });
    const project = projectFromParams(req);
    const { new_name: newName, update_claude_name: updateClaudeName = true, stop_session: stopSession = false } = parsed.data;
    if (!isValidProjectName(newName)) return res.status(400).json({ error: 'invalid new name' });
    if (newName === project.name) return res.status(400).json({ error: 'the new name is the same as the old one' });
    if (!(await projectExistsOnDisk(project))) return res.status(404).json({ error: 'project not found' });
    const target = resolveProject(project.root.key, newName);
    // resolveProject already confines both folders to the root; repeated
    // inline next to the filesystem access it protects.
    const rootPrefix = path.resolve(project.root.path) + path.sep;
    if (!path.resolve(project.dir).startsWith(rootPrefix) || !path.resolve(target.dir).startsWith(rootPrefix)) {
      return res.status(400).json({ error: 'invalid project name' });
    }
    if (renaming.has(project.key) || renaming.has(target.key) || repos.isCloning(project.key) || repos.isCloning(target.key)) {
      throw codedError('PROJECT_BUSY', 'this project is busy; try again in a moment');
    }
    lockedKeys = [project.key, target.key];
    for (const k of lockedKeys) renaming.add(k);
    const sessionRunning = await tmux.sessionExists(project.sessionName);
    if (sessionRunning && !stopSession) {
      throw codedError('SESSION_RUNNING', 'a session is running; stop it first, or send stop_session to have it stopped and started again');
    }
    if (target.sessionName !== project.sessionName && (await tmux.sessionExists(target.sessionName))) {
      throw codedError('PROJECT_BUSY', `a tmux session named "${target.sessionName}" is already running`);
    }
    await assertNoSessionClash(target);
    const folders = {
      oldDir: project.dir,
      newDir: target.dir,
      claudeHome: path.join(os.homedir(), '.claude'),
    };
    // Everything that can refuse the rename runs before the session is touched.
    const { realOld } = await preflight(folders);

    // The name Claude shows follows the folder unless the git origin sets it.
    const originName = await resolveProjectIdentity(project.dir);
    if (sessionRunning) await stopIdleSession(project);
    let result;
    try {
      result = await renameProject({
        ...folders,
        claudeJson: path.join(os.homedir(), '.claude.json'),
        backupRoot: path.join(stateDir(), 'rename-backups'),
        logger,
      });
    } catch (err) {
      if (sessionRunning) await restartAfterRename(project);
      throw err;
    }
    let worktreesRepaired = null;
    try {
      worktreesRepaired = await repairWorktrees(await claudePath(target), [realOld, project.dir]);
    } catch (err) {
      logger.warn({ event: 'rename_worktree_repair_failed', project: target.key, code: err.code }, 'git worktree links were not repaired; run git worktree repair in the project');
    }
    let stateMoved = true;
    try {
      await moveCcfleetState(project.key, target.key);
      const custom = (await projectSettings.getSettings(target.key)).remote_control_name;
      if (updateClaudeName && !custom && originName !== project.name && originName !== newName) {
        const current = await projectSettings.getSettings(target.key);
        await projectSettings.setSettings(target.key, {
          model: current.model ?? null,
          effort: current.effort ?? null,
          skip_permissions: current.skip_permissions ?? null,
          remote_control_name: newName,
        });
      }
    } catch (err) {
      stateMoved = false;
      logger.error({ event: 'rename_state_move_failed', from: project.key, to: target.key, code: err.code }, 'project renamed but ccfleet settings were not all moved');
    }
    eventFeed.record('project_renamed', target.key, { previousProject: project.key });
    const remoteControlName = await tmux.remoteControlNameFor(target).catch(() => null);
    const sessionRestarted = sessionRunning ? await restartAfterRename(target) : false;
    logger.info({
      event: 'project_renamed', session_restarted: sessionRestarted, worktrees_repaired: worktreesRepaired, from: project.key, to: target.key, history_moved: result.history_moved,
      transcripts_updated: result.transcripts_updated, claude_json_updated: result.claude_json_updated, state_moved: stateMoved, ip: req.ip,
    }, 'project renamed');
    res.json({
      project_name: newName,
      root: project.root.key,
      key: target.key,
      remote_control_name: remoteControlName,
      ...result,
      backup_dir: displayPath(result.backup_dir),
      ccfleet_state_moved: stateMoved,
      worktrees_repaired: worktreesRepaired,
      session_stopped: sessionRunning,
      session_restarted: sessionRestarted,
    });
  } catch (err) {
    if (sendLookupError(res, err)) return;
    const status = RENAME_ERRORS[err.code];
    if (status) return res.status(status).json({ error: err.message, code: err.code });
    if (err.code === 'RENAME_FAILED') {
      logger.error({ event: 'rename_failed', code: err.cause && err.cause.code }, 'project rename failed and was rolled back');
      return res.status(500).json({ error: err.message, code: err.code });
    }
    if (STATE_FILE_ERRORS.has(err.code)) return stateFileError(res, err);
    next(err);
  } finally {
    for (const k of lockedKeys) renaming.delete(k);
  }
});

// ---- create and clone repos ----

// A new folder reuses a name that may have old autostart or settings entries
// from a deleted repo. Those belong to the old repo, so drop them first.
async function clearStaleState(key) {
  await autostart.setAutostart(key, false);
  await projectSettings.clearSettings(key);
  await schedules.clearProject(key);
  scheduler.replan();
}

function repoError(res, err) {
  if (['INVALID_PROJECT', 'INVALID_CLONE_URL', 'INVALID_ROOT', 'PROJECT_IS_ROOT'].includes(err.code)) {
    return res.status(400).json({ error: err.message, code: err.code });
  }
  if (err.code === 'UNKNOWN_ROOT') return res.status(404).json({ error: err.message, code: err.code });
  if (['PROJECT_EXISTS', 'SESSION_NAME_CONFLICT'].includes(err.code)) return res.status(409).json({ error: err.message, code: err.code });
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
    const root = rootOrThrow(parsed.data.root);
    const key = projectKey(root.key, name);
    await assertCanCreate(root.key, name);
    const target = await repos.reserveProjectDir(root.path, name);
    try {
      await clearStaleState(key);
      await repos.gitInit(target);
    } catch (err) {
      await repos.releaseProjectDir(target);
      throw err;
    }
    logger.info({ event: 'repo_created', project_name: name, root: root.key, ip: req.ip }, 'empty repo created');
    res.status(201).json({ project_name: name, root: root.key, key });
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
    const root = rootOrThrow(parsed.data.root);
    const job = await repos.startClone({
      gitRoot: root.path,
      rootKey: root.key,
      url: parsed.data.url,
      name: parsed.data.name || undefined,
      logger,
      checkName: (name) => assertCanCreate(root.key, name),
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

    // First readable root, so one unmounted root doesn't blank the panel.
    let statfs = null;
    for (const r of getRoots()) {
      try {
        statfs = await fs.statfs(r.path);
        break;
      } catch (err) {
        logger.debug({ event: 'statfs_failed', root: r.key, code: err.code }, 'root not readable for disk stats');
      }
    }
    if (!statfs) return res.status(503).json({ error: 'no root is readable for disk stats' });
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
  try {
    res.json({ reloaded: reloadConfig() });
  } catch (err) {
    res.status(422).json({ error: err.message, code: err.code });
  }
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
    logger.info({ event: 'startup', port: PORT, roots: getRoots().map((r) => ({ key: r.key, path: r.path })) }, 'ccfleet listening');
    eventFeed.start(PORT);
    scheduler.start();
    summary.start();
    watchdog.start();
    autostart.runAutostart({
      logger,
      projectExists: async (key) => {
        try {
          return await projectExistsOnDisk(projectForKey(key));
        } catch (err) {
          if (['UNKNOWN_ROOT', 'INVALID_PROJECT', 'PROJECT_IS_ROOT'].includes(err.code)) return false;
          throw err;
        }
      },
      createSession: (key) => startProjectSession(projectForKey(key), 'autostart'),
    });
  });
}

app.locals.eventFeed = eventFeed;

module.exports = app;
