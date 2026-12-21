'use strict';

// Phone alerts through ntfy or a JSON webhook. Off unless configured. The
// destination comes only from ccfleet's environment, never from a request,
// and no alert carries prompt or reply text. The URL is never logged: an
// ntfy topic works like a password.

const { codedError } = require('./stateDir');

const PROVIDERS = ['ntfy', 'webhook'];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const TIMEOUT_MS = 5000;
const RETRY_DELAYS_MS = [2000, 8000];
// Wait before sending, so a prompt answered at once sends nothing.
const DEBOUNCE_MS = 10 * 1000;
// Between two alerts for one project; a later one waits its turn.
const PROJECT_INTERVAL_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_PER_HOUR = 30;

function invalid(message) {
  return codedError('ALERTS_INVALID', message);
}

function boolSetting(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw invalid(`${name} must be true or false`);
}

// Returns null when alerts are off. Messages never quote the URL or token.
function parseAlertConfig(env = process.env) {
  const provider = env.CCFLEET_ALERT_PROVIDER;
  if (!provider) return null;
  if (!PROVIDERS.includes(provider)) throw invalid('CCFLEET_ALERT_PROVIDER must be ntfy or webhook');
  const raw = env.CCFLEET_ALERT_URL || '';
  if (!raw || raw.length > 2048) throw invalid('CCFLEET_ALERT_URL is required (at most 2048 characters)');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalid('CCFLEET_ALERT_URL is not a valid URL');
  }
  if (url.username || url.password) throw invalid('CCFLEET_ALERT_URL must not contain credentials; use CCFLEET_ALERT_TOKEN');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw invalid('CCFLEET_ALERT_URL must be https (http is accepted for localhost only)');
  }
  if (provider === 'ntfy' && !/^\/(?:[^/]+\/)*[A-Za-z0-9_-]{1,64}$/.test(url.pathname)) {
    throw invalid('CCFLEET_ALERT_URL must end with the ntfy topic, e.g. https://ntfy.sh/<topic>');
  }
  const token = env.CCFLEET_ALERT_TOKEN || null;
  if (token && !/^[\x21-\x7e]{1,1024}$/.test(token)) throw invalid('CCFLEET_ALERT_TOKEN has characters that cannot be sent in a header');
  const minutes = env.CCFLEET_ALERT_LONG_TURN_MINUTES ? Number(env.CCFLEET_ALERT_LONG_TURN_MINUTES) : 0;
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) throw invalid('CCFLEET_ALERT_LONG_TURN_MINUTES must be a whole number from 0 to 1440');
  return {
    provider, url: url.href, token, longTurnMs: minutes * 60 * 1000, includeProject: boolSetting(env, 'CCFLEET_ALERT_INCLUDE_PROJECT'),
  };
}

const KINDS = {
  needs_input: { state: 'needs_input', text: (who) => `${who} needs input` },
  turn_finished: { state: 'idle', text: (who) => `${who} finished a long turn` },
};

function buildRequest(config, { kind, project, at }) {
  const message = KINDS[kind].text(config.includeProject ? `Claude Code in ${project}` : 'A Claude Code session');
  const headers = config.token ? { Authorization: `Bearer ${config.token}` } : {};
  if (config.provider === 'ntfy') {
    return { headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8', Title: 'ccfleet' }, body: message };
  }
  const payload = { event: kind, message, at: new Date(at).toISOString(), ...(config.includeProject ? { project } : {}) };
  return { headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) };
}

// deps: { config, logger, currentState(event) -> Promise<state | null> }
// currentState gives what the event's session is doing now; an alert that no
// longer matches it is not sent.
function createAlerts({ config, logger, currentState, fetchImpl = fetch, now = Date.now, wait, debounceMs = DEBOUNCE_MS }) {
  const pending = new Map(); // Claude's pid -> { kind, timer }
  const lastSent = new Map(); // project -> time
  let sentTimes = [];
  const pause = wait || ((ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); }));

  async function attempt(request) {
    try {
      const res = await fetchImpl(config.url, {
        method: 'POST', ...request, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.body) await res.body.cancel();
      if (res.ok) return { ok: true, status: res.status };
      return { ok: false, code: 'HTTP_ERROR', status: res.status, retry: res.status === 429 || res.status >= 500 };
    } catch (err) {
      return { ok: false, code: err.name === 'TimeoutError' ? 'TIMEOUT' : 'UNREACHABLE', retry: true };
    }
  }

  async function deliver(alert) {
    const request = buildRequest(config, alert);
    let result;
    let attempts = 0;
    do {
      if (attempts) await pause(RETRY_DELAYS_MS[attempts - 1]);
      result = await attempt(request);
      attempts += 1;
    } while (!result.ok && result.retry && attempts <= RETRY_DELAYS_MS.length);
    const fields = { event: result.ok ? 'alert_sent' : 'alert_failed', provider: config.provider, kind: alert.kind, status: result.status, code: result.code, attempts };
    if (result.ok) logger.info(fields, 'alert sent');
    else logger.warn(fields, 'alert was not delivered');
  }

  async function fire(event, kind) {
    pending.delete(event.pid);
    try {
      const state = await currentState(event);
      if (state !== KINDS[kind].state) {
        logger.debug({ event: 'alert_skipped', kind, state }, 'alert no longer applies');
        return;
      }
      const t = now();
      sentTimes = sentTimes.filter((at) => t - at < HOUR_MS);
      if (sentTimes.length >= MAX_PER_HOUR) {
        logger.warn({ event: 'alert_rate_limited', kind, limit: MAX_PER_HOUR }, 'alert dropped: hourly limit reached');
        return;
      }
      sentTimes.push(t);
      lastSent.set(event.project, t);
      await deliver({ kind, project: event.project, at: t });
    } catch (err) {
      logger.error({ event: 'alert_error', kind, code: err.code }, 'alert could not be processed');
    }
  }

  function cancel(pid) {
    const p = pending.get(pid);
    if (p) clearTimeout(p.timer);
    pending.delete(pid);
  }

  function schedule(event, kind) {
    const p = pending.get(event.pid);
    // A repeat (PermissionRequest, then Notification) keeps the first timer.
    if (p && p.kind === kind) return;
    cancel(event.pid);
    const last = lastSent.get(event.project);
    const cooldown = last === undefined ? 0 : last + PROJECT_INTERVAL_MS - now();
    const timer = setTimeout(() => fire(event, kind), Math.max(debounceMs, cooldown));
    timer.unref();
    pending.set(event.pid, { kind, timer });
  }

  return {
    // `event` is a hook event with its `pid`; `turnMs` is how long the turn
    // took when it ends one. Without a pid it cannot be tied to a session.
    handle(event, turnMs) {
      if (!event.pid) return;
      if (event.type === 'needs_input') schedule(event, 'needs_input');
      else if (event.type === 'turn_finished' && event.reason !== 'interrupted' && config.longTurnMs && turnMs !== null && turnMs >= config.longTurnMs) schedule(event, 'turn_finished');
      else if (['turn_started', 'turn_finished', 'session_started', 'session_ended'].includes(event.type)) cancel(event.pid);
    },
    stop() { for (const pid of [...pending.keys()]) cancel(pid); },
  };
}

module.exports = { MAX_PER_HOUR, PROJECT_INTERVAL_MS, createAlerts, parseAlertConfig };
