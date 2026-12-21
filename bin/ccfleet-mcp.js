#!/usr/bin/env node
'use strict';

// Local MCP server that lets Claude (desktop app or Claude Code) manage a
// ccfleet host through its HTTP API. Configure with CCFLEET_URL and, if
// ccfleet sits behind Cloudflare Access or basic auth, CCFLEET_HEADERS or
// CCFLEET_BASIC_AUTH. See docs/mcp.md.

const { configFromEnv, createClient } = require('../mcp/client');
const { senderHeaders } = require('../mcp/sender');
const { serve } = require('../mcp/server');

function log(level, fields) {
  process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), level, ...fields })}\n`);
}

async function main() {
  const config = configFromEnv();
  if (config.insecure) {
    log('warn', { event: 'insecure_transport', message: 'credentials will be sent over plain http to a non-local host; use https or a VPN' });
  }
  log('info', { event: 'startup', base_url: config.baseUrl, extra_headers: Object.keys(config.headers).length });
  serve(createClient({ ...config, headers: { ...config.headers, ...(await senderHeaders()) } }));
}

main().catch((err) => {
  log('error', { event: 'startup_failed', code: err.code, message: err.message });
  process.exit(1);
});
