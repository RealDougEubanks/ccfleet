'use strict';

// HTTP client for the ccfleet API, used by the MCP bridge. Every request has
// a timeout; credentials come from the environment and are never logged.

const DEFAULT_TIMEOUT_MS = 20000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const MAX_HEADER_VALUE = 4096;
const MAX_HEADERS = 20;
// Headers the client sets itself.
const RESERVED_HEADERS = new Set(['content-type', 'content-length', 'host', 'connection', 'transfer-encoding']);

class BridgeError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    if (status) this.status = status;
  }
}

function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

// Reads CCFLEET_URL, CCFLEET_HEADERS (a JSON object of extra request
// headers, e.g. Cloudflare Access service-token headers), CCFLEET_BASIC_AUTH
// ("user:pass") and CCFLEET_TIMEOUT_MS.
function configFromEnv(env = process.env) {
  let url;
  try {
    url = new URL(env.CCFLEET_URL || '');
  } catch {
    throw new BridgeError('CONFIG', 'CCFLEET_URL must be the ccfleet address, e.g. https://ccfleet.example.com');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new BridgeError('CONFIG', 'CCFLEET_URL must use http or https');
  if (url.username || url.password) throw new BridgeError('CONFIG', 'put credentials in CCFLEET_BASIC_AUTH, not in CCFLEET_URL');

  const headers = {};
  if (env.CCFLEET_HEADERS) {
    let parsed;
    try {
      parsed = JSON.parse(env.CCFLEET_HEADERS);
    } catch {
      throw new BridgeError('CONFIG', 'CCFLEET_HEADERS must be a JSON object of header names to values');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BridgeError('CONFIG', 'CCFLEET_HEADERS must be a JSON object of header names to values');
    }
    const entries = Object.entries(parsed);
    if (entries.length > MAX_HEADERS) throw new BridgeError('CONFIG', `CCFLEET_HEADERS may set at most ${MAX_HEADERS} headers`);
    for (const [name, value] of entries) {
      if (!HEADER_NAME_RE.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) {
        throw new BridgeError('CONFIG', `CCFLEET_HEADERS: header name "${name.slice(0, 64)}" is not allowed`);
      }
      // eslint-disable-next-line no-control-regex -- header values must not carry control characters
      if (typeof value !== 'string' || value.length > MAX_HEADER_VALUE || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new BridgeError('CONFIG', `CCFLEET_HEADERS: value for "${name}" must be a single-line string`);
      }
      headers[name] = value;
    }
  }
  if (env.CCFLEET_BASIC_AUTH) {
    if (!/^[^:\r\n]+:[^\r\n]*$/.test(env.CCFLEET_BASIC_AUTH)) throw new BridgeError('CONFIG', 'CCFLEET_BASIC_AUTH must be user:password');
    headers.Authorization = `Basic ${Buffer.from(env.CCFLEET_BASIC_AUTH).toString('base64')}`;
  }
  const timeoutMs = env.CCFLEET_TIMEOUT_MS ? Number(env.CCFLEET_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) {
    throw new BridgeError('CONFIG', 'CCFLEET_TIMEOUT_MS must be between 1000 and 120000');
  }
  const baseUrl = url.origin + url.pathname.replace(/\/+$/, '');
  const insecure = url.protocol === 'http:' && !isLoopback(url.hostname) && Object.keys(headers).length > 0;
  return { baseUrl, headers, timeoutMs, insecure };
}

function createClient({ baseUrl, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS }, fetchImpl = fetch) {
  async function request(method, path, body) {
    if (typeof path !== 'string' || !path.startsWith('/api/')) throw new BridgeError('INTERNAL', 'bad API path');
    let res;
    try {
      res = await fetchImpl(baseUrl + path, {
        method,
        headers: { ...headers, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
    } catch (err) {
      if (err.name === 'TimeoutError') throw new BridgeError('TIMEOUT', `ccfleet did not answer within ${timeoutMs / 1000}s`);
      throw new BridgeError('UNREACHABLE', `cannot reach ccfleet: ${err.cause?.code || err.message}`);
    }
    // A redirect usually means an SSO login page (e.g. Cloudflare Access
    // without valid service-token headers).
    if (res.status >= 300 && res.status < 400) {
      throw new BridgeError('AUTH', `ccfleet redirected the request (HTTP ${res.status}); check the access headers in CCFLEET_HEADERS`, res.status);
    }
    if (res.status === 204) return null;
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new BridgeError('TOO_LARGE', 'ccfleet response too large');
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      throw new BridgeError('BAD_RESPONSE', `ccfleet returned non-JSON (HTTP ${res.status}); is CCFLEET_URL right and are the access headers accepted?`, res.status);
    }
    if (!res.ok) {
      const code = res.status === 401 || res.status === 403 ? 'AUTH' : 'API';
      throw new BridgeError(code, (data && data.error) || `HTTP ${res.status}`, res.status);
    }
    return data;
  }
  return {
    get: (path) => request('GET', path),
    post: (path, body = {}) => request('POST', path, body),
    put: (path, body) => request('PUT', path, body),
    del: (path) => request('DELETE', path),
  };
}

module.exports = { BridgeError, configFromEnv, createClient };
