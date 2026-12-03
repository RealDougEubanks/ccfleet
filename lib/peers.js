'use strict';

// Other ccfleet hosts shown on this dashboard. Configured in .env:
//   CCFLEET_PEERS=studio=https://studio.example.com,linux=http://100.64.0.7:3001
//   CCFLEET_PEER_HEADERS={"studio":{"CF-Access-Client-Id":"…","CF-Access-Client-Secret":"…"}}
// This server fetches each peer's /api/sessions, so the browser never needs
// the peers' credentials. Peer responses are validated and cleaned like any
// other untrusted input.

const { z } = require('zod');
const { parseHeaderObject } = require('./httpHeaders');
const { cleanDisplayText } = require('./sanitize');
const { codedError } = require('./stateDir');

const PEER_KEY_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const MAX_PEERS = 20;
const FETCH_TIMEOUT_MS = 5000;
const CACHE_MS = 4000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_SESSIONS = 200;

function parsePeersConfig(raw, headersRaw) {
  if (!raw || !raw.trim()) return [];
  let headerMap = {};
  if (headersRaw && headersRaw.trim()) {
    try {
      headerMap = JSON.parse(headersRaw);
    } catch {
      throw codedError('PEERS_INVALID', 'CCFLEET_PEER_HEADERS must be a JSON object of peer keys to header objects');
    }
    if (!headerMap || typeof headerMap !== 'object' || Array.isArray(headerMap)) {
      throw codedError('PEERS_INVALID', 'CCFLEET_PEER_HEADERS must be a JSON object of peer keys to header objects');
    }
  }
  const peers = [];
  for (const part of raw.split(',').map((p) => p.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    const key = i > 0 ? part.slice(0, i) : '';
    if (!PEER_KEY_RE.test(key)) throw codedError('PEERS_INVALID', `CCFLEET_PEERS: "${part.slice(0, 40)}" needs the form key=url with a lowercase key`);
    let url;
    try {
      url = new URL(part.slice(i + 1));
    } catch {
      throw codedError('PEERS_INVALID', `CCFLEET_PEERS: the URL for "${key}" is not valid`);
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw codedError('PEERS_INVALID', `CCFLEET_PEERS: the URL for "${key}" must be http(s) without credentials`);
    }
    if (peers.some((p) => p.key === key)) throw codedError('PEERS_INVALID', `CCFLEET_PEERS: "${key}" is listed twice`);
    let headers = {};
    if (Object.hasOwn(headerMap, key)) {
      try {
        headers = parseHeaderObject(headerMap[key]);
      } catch (err) {
        throw codedError('PEERS_INVALID', `CCFLEET_PEER_HEADERS.${key}: ${err.message}`);
      }
    }
    peers.push({ key, url: url.origin + url.pathname.replace(/\/+$/, ''), headers });
  }
  if (peers.length > MAX_PEERS) throw codedError('PEERS_INVALID', `CCFLEET_PEERS: at most ${MAX_PEERS} peers`);
  return peers;
}

const str = (max) => z.string().max(10000).transform((v) => cleanDisplayText(v, max));
const optStr = (max) => str(max).nullable().optional().transform((v) => v ?? null);
const isoish = z.string().max(40).nullable().optional().transform((v) => (v && !Number.isNaN(Date.parse(v)) ? v : null));
const STATES = ['needs_input', 'working', 'idle', 'exited', 'unknown'];
const activitySchema = z.object({
  state: z.string().max(20).transform((v) => (STATES.includes(v) ? v : 'unknown')),
  detail: optStr(160),
}).passthrough().nullable().optional();

const peerSessionSchema = z.object({
  session_name: str(96),
  project_name: optStr(64),
  root: optStr(24),
  started_at: isoish,
  last_activity_at: isoish,
  activity: activitySchema,
}).passthrough();

const peerResponseSchema = z.object({
  sessions: z.array(peerSessionSchema).max(1000),
  other_sessions: z.array(peerSessionSchema).max(1000).optional(),
}).passthrough();

function shape(s, managed) {
  return {
    session_name: s.session_name,
    project_name: s.project_name,
    root: s.root,
    started_at: s.started_at,
    last_activity_at: s.last_activity_at,
    activity: s.activity ? { state: s.activity.state, detail: s.activity.detail } : { state: 'unknown', detail: null },
    managed,
  };
}

async function fetchPeer(peer, fetchImpl) {
  const started = Date.now();
  let res;
  try {
    res = await fetchImpl(`${peer.url}/api/sessions`, {
      headers: { ...peer.headers, Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch (err) {
    return { ok: false, error: err.name === 'TimeoutError' ? 'TIMEOUT' : 'UNREACHABLE', ms: Date.now() - started };
  }
  if (res.status >= 300 && res.status < 400) return { ok: false, error: 'AUTH_REDIRECT', status: res.status, ms: Date.now() - started };
  if (res.status === 401 || res.status === 403) return { ok: false, error: 'AUTH', status: res.status, ms: Date.now() - started };
  if (!res.ok) return { ok: false, error: 'HTTP_ERROR', status: res.status, ms: Date.now() - started };
  const text = await res.text();
  if (text.length > MAX_RESPONSE_BYTES) return { ok: false, error: 'TOO_LARGE', ms: Date.now() - started };
  let parsed;
  try {
    parsed = peerResponseSchema.safeParse(JSON.parse(text));
  } catch {
    return { ok: false, error: 'BAD_RESPONSE', status: res.status, ms: Date.now() - started };
  }
  if (!parsed.success) return { ok: false, error: 'BAD_RESPONSE', status: res.status, ms: Date.now() - started };
  const sessions = parsed.data.sessions.map((s) => shape(s, true))
    .concat((parsed.data.other_sessions || []).map((s) => shape(s, false)))
    .slice(0, MAX_SESSIONS);
  return { ok: true, sessions, ms: Date.now() - started };
}

function createPeers(getPeers, { logger, fetchImpl = fetch } = {}) {
  const cache = new Map();
  const lastOk = new Map();

  async function one(peer) {
    const hit = cache.get(peer.key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    // Share one request between concurrent callers.
    if (hit && hit.pending) return hit.pending;
    const pending = fetchPeer(peer, fetchImpl).then((r) => {
      const prevOk = lastOk.get(peer.key);
      if (r.ok !== prevOk && logger) {
        const level = r.ok ? 'info' : 'warn';
        logger[level]({ event: r.ok ? 'peer_reachable' : 'peer_unreachable', peer: peer.key, code: r.error, status: r.status, ms: r.ms }, r.ok ? 'peer reachable' : 'peer request failed');
      }
      lastOk.set(peer.key, r.ok);
      const value = {
        key: peer.key,
        url: peer.url,
        ok: r.ok,
        error: r.ok ? null : r.error,
        sessions: r.ok ? r.sessions : [],
        checked_at: new Date().toISOString(),
      };
      cache.set(peer.key, { at: Date.now(), value });
      return value;
    });
    cache.set(peer.key, { ...(hit || { at: 0 }), pending });
    return pending;
  }

  return { list: () => Promise.all(getPeers().map(one)) };
}

module.exports = { createPeers, fetchPeer, parsePeersConfig };
