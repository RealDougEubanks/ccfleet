'use strict';

// Tells ccfleet which session this bridge runs in, for labels, hop counts and
// rate limits. ccfleet takes it as a claim, not as proof.

const { execFile } = require('child_process');
const os = require('os');
const { SENDER_HEADER, cleanHost, parseSender } = require('../lib/agentSender');

const TMUX_TIMEOUT_MS = 2000;

function tmuxSessionName(pane) {
  return new Promise((resolve) => {
    execFile('tmux', ['display-message', '-p', '-t', pane, '#{session_name}'], { timeout: TMUX_TIMEOUT_MS }, (err, stdout) => {
      // Not in tmux, or tmux is unreachable: only the host is reported.
      resolve(err ? null : stdout.trim());
    });
  });
}

async function senderHeaders({ env = process.env, hostname = os.hostname(), sessionName = tmuxSessionName } = {}) {
  const host = cleanHost(hostname);
  const session = /^%\d+$/.test(env.TMUX_PANE || '') ? await sessionName(env.TMUX_PANE) : null;
  const full = `${host}/${session}`;
  return { [SENDER_HEADER]: session && parseSender(full) ? full : host };
}

module.exports = { senderHeaders };
