<!--
doc: RUNBOOK
last-refreshed: 2026-06-01
generated-by: doc-refresh skill
-->

# Runbook — ccfleet

> **You were just paged. Start here.**

## Is the service alive?

```bash
# 1. Liveness — does the process answer at all?
curl -fsS http://localhost:3001/healthz

# 2. Readiness — can it reach tmux?
curl -fsS http://localhost:3001/readyz

# 3. Deep health — every dependency
curl -fsS http://localhost:3001/health | jq .

# 4. Tail logs
tail -F ~/Library/Logs/ccfleet/ccfleet.log
```

Expected healthy responses:

| Endpoint | Healthy body |
|----------|--------------|
| `/healthz` | `{"status":"ok"}` |
| `/readyz` | `{"status":"ok"}` |
| `/health` | `{"status":"ok","checks":{"claude":{...},"git_root":{...},"tmux":{...}},...}` |

## Service Overview

| Property | Value |
|----------|-------|
| Port | `3001` (override with `PORT`) |
| Health endpoints | `/healthz`, `/readyz`, `/health` |
| Log location | `~/Library/Logs/ccfleet/ccfleet.log` (rotated to `ccfleet.log.1` … `.5` at 10 MB when `LOG_FILE` is set, as the installers do), `ccfleet-error.log`, and `ccfleet-stdout.log` (only output from before the logger starts) |
| Log format | JSON (`pino`), ISO timestamps |
| Restart command | `launchctl kickstart -k system/com.ccfleet` |
| Deployed via | macOS launchd (`launchd/com.ccfleet.plist`) **or** Docker (`docker-compose.yml`) |
| Auth | Optional HTTP Basic (enabled when `BASIC_AUTH_USER` + `BASIC_AUTH_PASS` are set); otherwise delegated to Cloudflare Access |
| Network exposure | Private VPN / Cloudflare Access only — see [`SECURITY.md`](../SECURITY.md) |

## Start / Stop / Restart

### Docker

```bash
# Status
docker compose ps

# Start
docker compose up -d

# Restart ccfleet only
docker compose restart ccfleet

# Stop
docker compose down

# Tail logs
docker compose logs -f
```

### launchd (macOS native)

```bash
# Status (are both services running?)
launchctl list | grep ccfleet

# Restart ccfleet
launchctl kickstart -k system/com.ccfleet

# Restart ttyd
launchctl kickstart -k system/com.ccfleet.ttyd

# Stop ccfleet
launchctl bootout system/com.ccfleet

# Start ccfleet (if stopped)
launchctl bootstrap system /Library/LaunchDaemons/com.ccfleet.plist

# Run in foreground (debugging)
npm start
```

> **Note:** The launchd daemon has `KeepAlive: true`. A clean `process.exit(0)` (e.g. from `POST /api/system/restart`) triggers an automatic restart by launchd. `bootout` is the only way to stop it until the next reboot.

## Known Failure Modes

| Symptom | Root cause | Immediate fix |
|---------|-----------|---------------|
| Process exits at startup with `Set GIT_ROOT, CCFLEET_ROOTS, or both` | Neither variable is set | Set `GIT_ROOT` to an absolute path in `.env`, or list roots in `CCFLEET_ROOTS` |
| A folder that used to be a project is missing from the default root | It is now a root of its own (or holds one), so the outer root leaves it out | Expected. Its repos appear under that root's group instead |
| Process exits at startup naming `CCFLEET_ROOTS` (bad key, duplicate key, two roots on one folder, relative path) | The root list in `.env` is invalid. The log line (`config_error`) quotes the problem | Fix the entry it names. Keys are lowercase letters, digits and dashes; paths are absolute or start with `~/`; no root may sit inside another |
| **Reload config** shows an error about roots | The new `.env` has an invalid root list. ccfleet kept the roots it was already using (`config_reload_rejected` in the log) | Fix `.env` and press **Reload config** again |
| A root's group says ccfleet cannot read the folder, and `/health` shows `git_root: degraded` | That root's path is missing or unreadable (unmounted drive, typo, permissions). Other roots keep working | `ls -la <path>` as the ccfleet user. `/health` names the root key under `checks.git_root.roots` |
| A project shows **name clash** and Start session is disabled | Two projects map to the same tmux session name: `work-api` in the default root and `api` in root `work`, or `a.b` and `a_b` in one root | Rename one of the folders on disk. ccfleet refuses both rather than risk attaching one project's name to the other's session |
| After adding `CCFLEET_ROOTS`, the default root's sessions and settings are unchanged | By design: `GIT_ROOT` projects keep their session names and state keys | Nothing to do. Only projects in the new roots get `<key>-` session names |
| After changing a root's key in `.env`, its projects lost Start at boot and Settings | State is keyed by root key (`<key>/<project>`). The old entries still exist under the old key | Tick the boxes again, or rename the keys in `autostart.json` and `project-settings.json` by hand while ccfleet is stopped. The old entries are harmless |
| `/readyz` returns 503 with `tmux unavailable` | `tmux` not on `PATH` for the launchd process | `brew install tmux` and restart the daemon |
| `/health` reports `claude: fail` | `claude` CLI missing or not on `PATH` | Install Claude Code and verify with `which claude` |
| `/health` reports `claude_auth: fail` | The `claude` CLI has no readable login for the service user, either never logged in or logged out | SSH in as that user, run `claude`, then `/login` with your Claude subscription. Confirm `/health` shows `claude_auth: ok` |
| `/health` reports `claude_auth: degraded`, or sessions start but never appear in Remote Control | `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` is set in ccfleet's `.env` or the service environment. Either one overrides the subscription login and supports model calls only, with no Remote Control and no claude.ai MCP connectors | Remove the variable, restart ccfleet, then stop and start the affected sessions. `method` in the check shows which login claude used |
| A project with **Start at boot** ticked did not start after a reboot | ccfleet retried for about two minutes and gave up. Its row shows an **autostart failed** badge | `grep autostart_ <log dir>/ccfleet.log` (launchd: `~/Library/Logs/ccfleet/`) for the error, fix the cause, then press **Start session**. `GET /api/autostart` shows the last run |
| Dashboard toast `autostart: autostart list is unreadable or invalid` and the toggles are disabled | `autostart.json` in the state directory is corrupt or unreadable. ccfleet refuses to overwrite it | Fix the JSON by hand (`{ "version": 1, "projects": [...] }`) or delete the file, then restart ccfleet. The log line `autostart_config_error` names the path |
| Session start fails with `a ccfleet state file is unreadable or invalid` and code `SETTINGS_FILE_INVALID` | `project-settings.json` in the state directory is corrupt. ccfleet refuses to start sessions rather than silently drop per-project overrides | Fix the JSON by hand (`{ "version": 1, "projects": { "<name>": { ... } } }`) or delete the file to reset every project to the defaults, then restart ccfleet |
| A project runs with the wrong model or permission setting | An override on the project or on its root, or the session was started before the change | Open **Settings** on the project: each Default label names where the value comes from (`.env` or the root). Check **Root settings** on its group too. Press **Save & reload** to apply to a running session. The `session_created` log line lists the overrides used |
| Session start fails with code `ROOTS_FILE_INVALID` | `roots.json` in the state directory is corrupt. Sessions are refused rather than started without their root defaults | Fix the JSON (`{ "version": 1, "roots": { "<key>": { ... } } }`) or delete the file to reset display names and root defaults, then restart ccfleet |
| Clone shows **clone failed** with `could not read Username` or `terminal prompts disabled` | Private HTTPS repo and the account ccfleet runs as has no git credential helper | Configure one for that account (`gh auth setup-git`, or `git config --global credential.helper osxkeychain` and sign in once from a terminal), or use an SSH URL |
| Clone fails with `Host key verification failed` or `Permission denied (publickey)` | The SSH host is not in `known_hosts`, or the key needs a passphrase. Dashboard clones run ssh with `BatchMode=yes`, so they cannot prompt | As the ccfleet user, run `ssh -T git@<host>` once and accept the key; load the key into the agent or use a key without a passphrase |
| Clone or New repo says the folder already exists | A folder, file, or symlink with that name is in the chosen root. ccfleet never overwrites it | Remove the old folder yourself if it is not needed, or run `git clone <url> <other-name>` in that root's folder by hand. The dashboard deliberately offers neither |
| A half-cloned project shows up after ccfleet restarted mid-clone | Clone jobs live in memory. A restart kills git and leaves the partial folder behind | Delete the folder in its root by hand and clone again |
| A session you killed comes back | Its **Start at boot** box is ticked and ccfleet restarted | Untick the box before killing the session, if it shouldn't come back |
| `/health` reports `git_root: fail` | No root is readable | `ls -la` each path in `GIT_ROOT` and `CCFLEET_ROOTS`, fix `.env` |
| Every API call returns 401 | Basic auth is enabled and credentials are wrong or `.env` was rotated | Verify `BASIC_AUTH_USER` and `BASIC_AUTH_PASS` in `.env` match what the client sends |
| `POST /api/sessions` returns 409 | A tmux session with the sanitized name already exists | `tmux kill-session -t <name>` then retry, or use the Kill button in the UI |
| `POST /api/sessions` succeeds but claude exits immediately | `--continue` flag against a project with no history (should not happen — ccfleet checks first); or `claude` not on the PATH inside tmux | `tmux attach -t <name>` to see the error, then check the log `session_created` event |
| `POST /api/sessions` succeeds but the session never appears in Remote Control | Claude is blocked on the workspace-trust dialog (ccfleet should pre-trust — verify `~/.claude.json` has `projects[<path>].hasTrustDialogAccepted = true`, where `<path>` is the folder's real path with symlinks resolved) | `tmux attach -t <name>` to dismiss the prompt; check the log line `trust_granted` field |
| `ccfleet.log` keeps growing and never rotates | The service was installed before `LOG_FILE` existed, so launchd or systemd still appends stdout to it | Add `LOG_FILE=<log dir>/ccfleet.log` to `.env` and restart, or re-run the installer, which also moves stdout to `ccfleet-stdout.log`. The first write rotates the old file to `ccfleet.log.1`; delete it once you no longer need it |
| `log_rotate_failed` on stderr | ccfleet could not rename a log file (permissions, a directory in the way) | Logging continues in the current file; fix the permissions on the log directory. It retries after another `LOG_MAX_SIZE_MB` of logs |
| Rate limit (`429`) hit | More than `RATE_LIMIT_PER_MINUTE` (default 600) requests a minute from one IP; each open dashboard tab uses about 72. Logged as `rate_limit_tripped` | Close stale tabs or raise `RATE_LIMIT_PER_MINUTE` in `.env` and restart |
| ttyd crash-loops at boot | `tmux` server not running yet when ttyd starts | The launchd wrapper uses `tmux new-session -A -s main` which creates the server on first attach — this should self-heal |
| `.env` save returns `422` | The project's `.env` file is larger than 64 KB | Reduce the file size or edit it directly on the host with a text editor |
| `.env` save returns `404` for a project that exists | The project directory exists but has no `.git` entry, so `projectExists()` returns false | Confirm `ls <root path>/<project>/.git` exists, and that the request's `?root=` names the right root |
| **Save & reload** button not visible in the env dialog | No active tmux session for that project | Start a session first via **Start session**, then open the env editor |
| **Save & reload** returns `404` with "no active session" | The session was killed between the dialog opening and the reload click | Start a new session after saving |
| Session reload (respawn-pane) silently fails — claude does not restart | `tmux` version older than 3.0 (no `-k` flag on `respawn-pane`) | `tmux -V` to check version; upgrade with `brew upgrade tmux` on macOS |

## Environment Variables

| Variable | Required | Description | Where to find it |
|----------|----------|-------------|------------------|
| `PORT` | no | HTTP port (default `3001`) | `.env` |
| `GIT_ROOT` | this or `CCFLEET_ROOTS` | Directory of git projects (the default root) | `.env` |
| `CCFLEET_ROOTS` | this or `GIT_ROOT` | Extra roots as `key=path,key=path` | `.env` |
| `RATE_LIMIT_PER_MINUTE` | no | API requests per IP per minute (default 600) | `.env` |
| `BASIC_AUTH_USER` | no | Username for optional HTTP Basic auth | `.env` |
| `BASIC_AUTH_PASS` | no | Password for optional HTTP Basic auth | `.env` — generated locally, never shared |
| `TTYD_URL` | no | URL of the optional `ttyd` terminal | `.env` |
| `REMOTE_CONTROL_URL` | no | Override URL for the Open button | `.env` |
| `LOG_LEVEL` | no | `pino` level (`trace`/`debug`/`info`/`warn`/`error`) | `.env` |

## Rollback

```bash
# 1. See recent commits
git log --oneline -10

# 2. Revert the last commit (safe — creates a new commit)
git revert HEAD

# 3. Reinstall dependencies if package.json changed
npm install

# 4. Restart the service
launchctl kickstart -k system/com.ccfleet

# 5. Confirm health
curl -fsS http://localhost:3001/health | jq .
```

## Escalation Path

Solo-maintained personal project. If the maintainer is unreachable and the service is impacting work, stop it with `launchctl bootout system/com.ccfleet` and SSH into the Mac Mini to drive `claude` over `tmux` directly.
