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
| `GIT_ROOT` | one of these two | — | Directory of git project subdirectories. Becomes the root with key `default`: its sessions keep unprefixed tmux names and its autostart and settings entries are stored under the bare project name. May start with `~/` | `lib/roots.js` |
| `CCFLEET_ROOTS` | one of these two | — | Extra project folders as comma-separated `key=path` pairs, e.g. `client-1=~/clients/one,side=~/side`. Keys: lowercase letters, digits and dashes, starting with a letter or digit, at most 24 characters, not `default`. Up to 20 roots in all. A root may sit inside another (e.g. `clients=~/git/clients` with `GIT_ROOT=~/git`); the outer root then skips that folder. Two roots may not share a folder. Sessions in these roots are named `<key>-<project>`. Paths cannot contain commas. An invalid value stops ccfleet at startup; on **Reload config** it is rejected and the running roots are kept. Display names and per-root defaults are set in the dashboard, not here | `lib/roots.js` |
| `CLAUDE_MODEL` | no | `claude-sonnet-4-6` | Model name passed to `claude --model`. A project's Settings dialog can override it | `lib/claude.js` |
| `CLAUDE_EFFORT` | no | `medium` | Effort level passed to `claude --effort`. Must be `low`, `medium`, `high`, or `highest`. A project's Settings dialog can override it | `lib/claude.js` |
| `CLAUDE_SKIP_PERMISSIONS` | no | `false` | Set to `true` to pass `--dangerously-skip-permissions` to every claude session. **Disables all permission prompts — claude can read, write, and delete any file your account can access without asking.** Only enable if you fully understand and accept the risk. Never set on a shared machine. A project's Settings dialog can override it in either direction, so you can leave this off and turn prompts off only for the projects that need it | `lib/claude.js` |
| `REMOTE_CONTROL_PREFIX` | no | `os.hostname()` | Host prefix prepended to the per-session `--remote-control` identifier. Defaults to the machine hostname. Set this explicitly if the hostname is long, ambiguous, or changes (e.g. DHCP) | `lib/claude.js` |
| `TTYD_URL` | no | empty | URL of the optional `ttyd` browser terminal. Attach button hidden when unset | `server.js` |
| `REMOTE_CONTROL_URL` | no | `https://claude.ai/code` | URL the Open button deep-links to | `server.js` |
| `LOG_FILE` | no | unset (logs go to stdout) | Absolute path for ccfleet's JSON log. When set, ccfleet writes the file itself (mode `0600`) and rotates it by size: `ccfleet.log` → `ccfleet.log.1` → … The launchd and systemd installers set it to `<log dir>/ccfleet.log`. Leave unset under Docker or journald, which keep stdout themselves. Read at startup only | `lib/logFile.js` |
| `LOG_MAX_SIZE_MB` | no | `10` | Rotate `LOG_FILE` when it reaches this size (1–1024) | `lib/logFile.js` |
| `LOG_MAX_FILES` | no | `5` | Rotated files to keep (1–50); the oldest is overwritten | `lib/logFile.js` |
| `LOG_LEVEL` | no | `info` | `pino` log level (`trace`, `debug`, `info`, `warn`, `error`, `fatal`) | `lib/logger.js` |
| `RATE_LIMIT_PER_MINUTE` | no | `600` | API requests allowed per client IP per minute. Each open dashboard tab polls about 72 a minute. Must be a whole number from 1 to 100000. Rate-limit trips are logged as `rate_limit_tripped` warnings | `server.js` |
| `CCFLEET_STATE_DIR` | no | macOS: `~/Library/Application Support/ccfleet`; elsewhere: `$XDG_STATE_HOME/ccfleet` or `~/.local/state/ccfleet` | Absolute path where ccfleet keeps its own state (`autostart.json`, `project-settings.json`, `roots.json`, `schedules.json`, `events.jsonl`, `agent-messages.json`, `summary.json`, and `tasks/`, which jobs outside ccfleet write). A relative path is rejected. Set it under Docker to a mounted volume so the Start at boot list and per-project settings survive container recreation | `lib/stateDir.js` |
| `CCFLEET_EVENTS_RETENTION_DAYS` | no | `30` | Days the event history is kept (1–365). Read at startup only; an invalid value stops ccfleet | `lib/eventStore.js` |
| `CCFLEET_EVENTS_MAX_MB` | no | `5` | Largest size of `events.jsonl` (1–100). The oldest events are dropped first. The history is also held in memory. Read at startup only; an invalid value stops ccfleet | `lib/eventStore.js` |
| `CCFLEET_SUMMARY_CRON` | no | unset (off) | When to write the [overnight summary](spec.md#overnight-summary), as a five-field cron expression in server time, such as `0 7 * * *`. Read at startup only; an invalid value stops ccfleet. **Write One Now** on the dashboard works without it | `lib/summary.js` |
| `CCFLEET_SUMMARY_MODEL` | no | `sonnet` | Model that writes the summary | `lib/summary.js` |
| `CCFLEET_ALERT_PROVIDER` | no | unset (alerts off) | `ntfy` or `webhook`. See [Phone alerts](#phone-alerts) | `lib/alerts.js` |
| `CCFLEET_ALERT_URL` | with a provider | — | The ntfy topic URL (`https://ntfy.sh/<topic>`) or the webhook URL. Must be `https`; `http` is accepted for localhost only. No credentials in the URL | `lib/alerts.js` |
| `CCFLEET_ALERT_TOKEN` | no | — | Sent as `Authorization: Bearer <token>` | `lib/alerts.js` |
| `CCFLEET_ALERT_INCLUDE_PROJECT` | no | `false` | `true` puts the project's name in the alert. It then leaves this machine and passes through the alert service | `lib/alerts.js` |
| `CCFLEET_ALERT_LONG_TURN_MINUTES` | no | `0` (off) | Also alert when a turn that took at least this many minutes finishes (0–1440) | `lib/alerts.js` |
| `BASIC_AUTH_USER` | no | — | Username for optional HTTP Basic authentication. Both this and `BASIC_AUTH_PASS` must be set to enable basic auth | `lib/auth.js` |
| `BASIC_AUTH_PASS` | no | — | Password for optional HTTP Basic authentication | `lib/auth.js` |
| `GIT_SSH_COMMAND` | no | `ssh -o BatchMode=yes` for clones | Standard git variable. When set, dashboard clones use it as-is instead of ccfleet's default. Keep `BatchMode=yes` in it, or an unknown host key or passphrase prompt will hang the clone until its 30-minute limit | `lib/repos.js` |

## Variables that must not be set

| Variable | Why |
|----------|-----|
| `CLAUDE_CODE_OAUTH_TOKEN` | A `claude setup-token` token overrides the subscription login for every session. It covers model calls only: Remote Control never starts and the claude.ai MCP connectors disappear. `/health` reports `claude_auth: degraded, method: oauth_token`. |
| `ANTHROPIC_API_KEY` | Same effect, billed to the API account instead of the subscription. |

ccfleet passes its environment to every session it starts, so anything in its `.env` reaches claude. See [Claude login](../README.md#claude-login).

## Phone alerts

Alerts need the Claude Code hook: run `node bin/ccfleet-install-hook.js`. Then set, for example:

```
CCFLEET_ALERT_PROVIDER=ntfy
CCFLEET_ALERT_URL=https://ntfy.sh/<long random topic>
```

Anyone who knows an ntfy.sh topic can read it, so pick a random one or use a server with access control and `CCFLEET_ALERT_TOKEN`. Alert settings are read at startup, so restart ccfleet after a change; **Reload config** does not apply them. An invalid setting leaves alerts off and logs a `config_error` that names the variable. Like everything in `.env`, these values are visible to the sessions ccfleet starts.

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
