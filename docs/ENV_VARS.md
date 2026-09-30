<!--
doc: ENV_VARS
last-refreshed: 2026-06-01
generated-by: doc-refresh skill
-->

# Environment Variables

Copy `.env.example` to `.env` and fill in all required values before running.

```bash
cp .env.example .env
# Edit .env in your preferred editor
```

## Variable Reference

| Variable | Required | Default | Description | Used in |
|----------|----------|---------|-------------|---------|
| `PORT` | no | `3001` | HTTP port the Express server binds to | `server.js` |
| `GIT_ROOT` | yes | — | Absolute path to the directory of git project subdirectories | `server.js`, `lib/projects.js` |
| `CLAUDE_MODEL` | no | `claude-sonnet-4-6` | Model name passed to `claude --model` | `lib/claude.js` |
| `CLAUDE_EFFORT` | no | `medium` | Effort level passed to `claude --effort`. Must be `low`, `medium`, `high`, or `highest` | `lib/claude.js` |
| `CLAUDE_SKIP_PERMISSIONS` | no | `false` | Set to `true` to pass `--dangerously-skip-permissions` to every claude session. **Disables all permission prompts — claude can read, write, and delete any file your account can access without asking.** Only enable if you fully understand and accept the risk. Never set on a shared machine. | `lib/claude.js` |
| `REMOTE_CONTROL_PREFIX` | no | `os.hostname()` | Host prefix prepended to the per-session `--remote-control` identifier. Defaults to the machine hostname. Set this explicitly if the hostname is long, ambiguous, or changes (e.g. DHCP) | `lib/claude.js` |
| `TTYD_URL` | no | empty | URL of the optional `ttyd` browser terminal. Attach button hidden when unset | `server.js` |
| `REMOTE_CONTROL_URL` | no | `https://claude.ai/code` | URL the Open button deep-links to | `server.js` |
| `LOG_LEVEL` | no | `info` | `pino` log level (`trace`, `debug`, `info`, `warn`, `error`, `fatal`) | `lib/logger.js` |
| `CCFLEET_STATE_DIR` | no | macOS: `~/Library/Application Support/ccfleet`; elsewhere: `$XDG_STATE_HOME/ccfleet` or `~/.local/state/ccfleet` | Absolute path where ccfleet keeps its own state (`autostart.json`). A relative path is rejected. Set it under Docker to a mounted volume so the Start at boot list survives container recreation | `lib/autostart.js` |
| `BASIC_AUTH_USER` | no | — | Username for optional HTTP Basic authentication. Both this and `BASIC_AUTH_PASS` must be set to enable basic auth | `lib/auth.js` |
| `BASIC_AUTH_PASS` | no | — | Password for optional HTTP Basic authentication | `lib/auth.js` |

## Variables that must not be set

| Variable | Why |
|----------|-----|
| `CLAUDE_CODE_OAUTH_TOKEN` | A `claude setup-token` token overrides the subscription login for every session. It covers model calls only: Remote Control never starts and the claude.ai MCP connectors disappear. `/health` reports `claude_auth: degraded, method: oauth_token`. |
| `ANTHROPIC_API_KEY` | Same effect, billed to the API account instead of the subscription. |

ccfleet passes its environment to every session it starts, so anything in its `.env` reaches claude. See [Claude login](../README.md#claude-login).

## Optional Basic Authentication

Basic auth is disabled by default. Access control is handled at the network layer by Cloudflare Access (for remote connections) and LAN trust (for local connections).

To enable basic auth as an additional credential layer, set both variables in `.env`:

```
BASIC_AUTH_USER=yourname
BASIC_AUTH_PASS=<paste openssl output>
```

Generate a strong password:

```bash
openssl rand -base64 32
```

When only one of the two variables is set, basic auth stays disabled.

## Secrets

`.env` is the source of truth for local secrets and is git-ignored — it is never committed. There is no central secrets manager. If you need to rotate `BASIC_AUTH_PASS`, update it in `.env` and restart the service.
