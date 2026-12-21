'use strict';

// Who an API request says it comes from. Nothing here is proof: any process
// that can reach ccfleet can send any header. It is used to label prompts, to
// count hops and to share out rate limits. What an agent may do at all is
// decided by the target project's agent_prompts setting.

const { cleanDisplayText } = require('./sanitize');

const SENDER_HEADER = 'x-ccfleet-sender';
// "<host>" or "<host>/<tmux session>", as the MCP bridge sends it.
const SENDER_RE = /^([a-zA-Z0-9._-]{1,64})(?:\/([a-zA-Z0-9_-]{1,96}))?$/;
const UNKNOWN_SENDER = 'unknown:';

// Browsers add Origin to every POST and PUT a page makes; the MCP bridge
// (older versions too), curl and scripts do not.
function isAutomated(req) {
  return !req.get('origin') || req.get(SENDER_HEADER) !== undefined;
}

// Returns { host, session } or null when the header is missing or malformed.
function parseSender(header) {
  const m = typeof header === 'string' ? header.match(SENDER_RE) : null;
  return m ? { host: m[1], session: m[2] || null } : null;
}

// A sender's label: the project key for a session of a project on this host,
// otherwise "host:<name>[/<session>]" or "unknown:". Project keys hold no
// colon, so the forms cannot be confused.
async function resolveSender(header, { hostname, projectKeyForSession }) {
  const claimed = parseSender(header);
  if (!claimed) return UNKNOWN_SENDER;
  if (claimed.session && claimed.host === cleanHost(hostname)) {
    const key = await projectKeyForSession(claimed.session);
    if (key) return key;
  }
  return `host:${claimed.host}${claimed.session ? `/${claimed.session}` : ''}`;
}

// A host name reduced to the characters the header allows.
function cleanHost(name) {
  return cleanDisplayText(name, 64).replace(/[^a-zA-Z0-9._-]/g, '-') || 'unnamed';
}

module.exports = { SENDER_HEADER, UNKNOWN_SENDER, cleanHost, isAutomated, parseSender, resolveSender };
