# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

### Added
- **Overnight summary** — a dashboard panel with what each project did in the last 14 hours and what is left for you, written by Claude on a schedule (`CCFLEET_SUMMARY_CRON`, off by default) or with **Write One Now**. The Claude call has no tools. If it fails, the facts ccfleet knows are still shown. Also `GET` and `POST /api/summary`, and the MCP tool `get_summary`. (`lib/summary.js`, `lib/summaryWriter.js`)
- **Scheduled tasks** — jobs run by launchd, cron or systemd can report to ccfleet by writing a JSON file, and appear on their project's page with their schedule, last result and a badge when a run failed or was missed. Read-only. Also in `GET /api/tasks`, the project detail and the MCP tool `list_tasks`. (`lib/tasks.js`, `docs/scheduledTasksSpec.md`)
- **Prompts between sessions** — MCP tools `send_prompt`, `wait_for_session` and `read_reply`, so one Claude session can hand work to another and read its answer. Off for every project until you run `bin/ccfleet-agent-prompts.js on <project>` in a terminal on the host; no API request or tool can turn it on. A prompt is typed only into an idle session with an empty input box, is marked as coming from another agent, and is limited to 2 hops and to hourly rates per sender, project and host. Sends, refusals and reads are audit-logged without their text. New endpoints under `/api/v1`. (`lib/agentMessaging.js`, `docs/spec.md`)
- **Coordinator role** — a Claude Code agent that answers "what is stuck?", hands out work and collects results, with only ccfleet's look, send, wait and read tools. (`agents/ccfleet-coordinator.md`, `docs/coordinator.md`)
- **Exact session status from Claude Code hooks** — `node bin/ccfleet-install-hook.js` adds a hook to your Claude Code settings that tells ccfleet when a turn starts, needs input or finishes. The installer keeps other hooks, backs the file up, and has `--dry-run` and `--uninstall`. `activity` in the API gains `source`, `since` and `reason`. Without the hook, or when an event was missed, status is read from the terminal as before. (`bin/ccfleet-hook.js`, `lib/sessionStatus.js`, `lib/hookInstaller.js`)
- **Event feed** — `GET /api/events` lists what happened in each session, with filters and paging, and `GET /api/events/stream` sends new events live. It covers the hook's events and what ccfleet does itself: sessions created, killed, reloaded and restarted, schedule runs and renames. Prompt and reply text is never stored. History is kept for 30 days and under 5 MB by default. (`lib/eventFeed.js`, `lib/eventStore.js`)
- **Phone alerts** — off by default. Set `CCFLEET_ALERT_PROVIDER` to `ntfy` or `webhook` to be told when a session needs input and, if you want, when a long turn finishes. The project name is sent only with `CCFLEET_ALERT_INCLUDE_PROJECT=true`. (`lib/alerts.js`)
- Sessions in `GET /api/sessions` include `pane_pid`.
- **Dashboard** — the start page is now an overview: a stoplight for every running session, the list of what needs you, recent changes, a timeline of the day, machine health, output tokens and a few awards. It updates as events arrive. The project list moved to **Projects** (`#/projects`). (`public/dashboard.js`, `lib/overview.js`, `lib/lights.js`, `lib/dayTimeline.js`)
- **Light board** — one large stoplight per session, with a wall mode for a spare screen (`#/lights`). Red: stopped until you answer. Yellow: a pull request is ready or failing, or Claude has exited. Green: working. Dark: idle.
- `GET /api/overview` and `GET /api/overview/today`, the data behind both pages.
- `input_received` event: a session that was waiting has moved on. Claude Code has no hook for this, so ccfleet checks a session every 5 seconds while it waits. (`lib/waitWatcher.js`)
- Theme menu: light, dark, or follow the device.

### Changed
- Buttons, links, headings, labels and statuses use Title Case, and headings and badges are no longer in all capitals. Full sentences are unchanged.
- **Schedules created over MCP or by scripts need an opened project.** Creating a scheduled prompt, or changing one's text, is refused for projects that don't accept prompts from agents, unless it comes from the dashboard. Existing schedules keep running and can still be paused, re-timed, run and deleted from anywhere.
- While a project accepts prompts from agents, only the dashboard can turn its permission prompts off.
- The settings file is re-read when it changes on disk.
- Merged and closed pull requests are checked on GitHub once an hour instead of once a minute.

### Fixed
- Scheduled prompts with **Start the Session First** always failed when the session was not running, after the change that added prompts between sessions.
- Such a prompt could also be typed before Claude's input box was on screen. The text then sat unsent in the box, although the run was recorded as sent. ccfleet now waits for the box, retries when it cannot look at a starting session, and logs why a run failed.
- Prompts over about 800 characters were taken by Claude Code for one or more pastes, and repeated stretches could be lost. ccfleet now types them in short pieces, for scheduled prompts too.
- A scheduled prompt ending in `;` lost it, and one ending in `\` stayed unsent in the input box.
- A draft that starts with an empty line now counts as unsent text.
- A working session was shown as idle when other footer items pushed "esc to interrupt" off the screen, so a scheduled prompt could be typed into it mid-turn. ccfleet now also reads the spinner line. (`lib/paneState.js`)

## [0.10.0] — 2026-12-16

### Security
- zod 3.25 → 4.6 (GHSA-mrhx-c7xc-m3w5, memory exhaustion on oversized collections; no patched 3.x release). proxy-addr 2.0.8 (GHSA-jqcg-44mw-7w3h, IP spoofing through IPv4-mapped IPv6 trust subnets). `npm audit fix` for body-parser, qs and dev-only tooling. `npm audit` reports 0 vulnerabilities.

### Added
- **Rename a project while its session runs** — **Rename** is now in the menu of active sessions too. ccfleet stops the session, renames the project and starts the session again in the same conversation. It refuses if claude is working, is waiting for an answer, or has unsent text in the input box, and runs every other check before it stops anything. If the rename fails, the session starts again under the old name. API and MCP: `stop_session: true`. Prompt history, Claude's list of local clones and git worktree links now follow a rename as well. (`lib/sessionStop.js`)
- **Scheduled prompts can wait for a busy session** — set **wait up to (minutes)** on a schedule (0 to 120). ccfleet checks every 30 seconds and sends when claude is free, instead of skipping the run. Field `wait_minutes` in the API and MCP tools. Run now on such a schedule returns 202 `queued`.
- **Other machines** — set `CCFLEET_PEERS` (and `CCFLEET_PEER_HEADERS` for Cloudflare Access or other auth) to list other ccfleet hosts. The dashboard shows each host's sessions and status in their own section. This server fetches them, so the browser never sees the peers' credentials. New endpoint `GET /api/peers`. (`lib/peers.js`)
- **Hand-started sessions** — Claude sessions running in tmux that aren't tied to a project folder now appear as **Other Claude sessions in tmux**, and in `other_sessions` from `GET /api/sessions`.
- **Restart a session if it stops** — opt-in per project in Settings. ccfleet checks every 30 seconds, restarts a stopped session after 10, 30, then 60 seconds, and gives up after more than three stops in ten minutes. A session stopped with ccfleet's Kill stays stopped. Projects show an **auto-restart** badge, and the detail page shows **restarting** or **auto-restart gave up**. (`lib/watchdog.js`)
- **Terminal preview and PR status on the detail page** — the last 30 lines of the session's terminal, and for PRs the conversation opened, whether each is open, draft, merged or closed and how many checks pass, fail or are running (from `gh` on the ccfleet host, cached for a minute and refreshed in the background). (`lib/prStatus.js`, `lib/paneState.js`)
- **Rename a project** — **Rename** in a project's ⋯ menu or on its detail page renames the folder and moves Claude's history with it. Each transcript's recorded `cwd` is rewritten with file times kept, so `claude --continue` still opens the last conversation. The `~/.claude.json` entry, Start at boot, settings and scheduled prompts move too. Everything touched is backed up first, and a failure part-way is rolled back. By default the Remote Control name follows the new name. Refused while the session is running. New endpoint `POST /api/projects/:name/rename`; MCP tool `rename_project`. (`lib/rename.js`)
- **Name in Claude** — project Settings can set the project part of the Remote Control name instead of the git origin's repo name.
- **MCP server** — `bin/ccfleet-mcp.js` lets Claude Desktop or Claude Code list projects and sessions, start and kill sessions, create and clone repos, set Start at boot and settings, and manage scheduled prompts. It runs locally and calls ccfleet's API, sending headers you configure (for example Cloudflare Access service-token headers). Kill and delete need explicit confirmation. Setup is in `docs/mcp.md`. (`mcp/`)
- **Scheduled prompts** — each project's detail page can schedule prompts with a cron expression. When one comes due, ccfleet types it into the running session, or skips the run if claude is working or waiting for you. A schedule can start the session first. Run now, pause and edit from the same panel; the last result shows on each schedule. New endpoints under `/api/schedules` and `/api/projects/:name/schedules`. (`lib/cron.js`, `lib/schedules.js`, `lib/scheduler.js`)
- **Project detail page** — selecting a project name opens a page for that project: what the session is doing (with the pending question when it needs input), token use for the current conversation, plan usage when Claude's status line shows it, CPU and memory of the session's processes, folder size, subagents with their task and recent steps, files changed in git, a filterable activity timeline and past conversations, marking the one `--continue` opens. Data comes from Claude Code's own session files (read-only, incrementally, so a large transcript is read once and then only what was appended), `git status`, `ps` and a cached background `du`. New endpoint `GET /api/projects/:name/detail`. (`lib/transcript.js`, `lib/projectDetail.js`, `server.js`, `public/`)
- **Focus layout** — active sessions are grouped by root in collapsible sections (remembered per browser), with sessions that need input listed first and a banner counting them. Each session is one row: status (needs input, working, idle), what it is doing or when it last replied and how long it has been idle, and **Open** plus a ⋯ menu for Attach terminal, Edit .env, Settings, Start at boot and Kill. Status filters count each state. **Start a session** replaces the full project list with a search box and one card per root that expands to that root's projects. (`public/`)
- **Session activity** — `GET /api/sessions` adds `last_activity_at` and `activity` (`needs_input`, `working`, `idle`, `exited`, `unknown`, with a short detail line and plan usage when shown), read from the bottom of each session's tmux pane. (`lib/paneState.js`, `lib/tmux.js`)
- **Start at boot** — each project row and session card has a checkbox that starts that project's session whenever ccfleet starts, including at boot under the launchd or systemd service. Projects start one at a time. Failed starts are retried with backoff for about two minutes before the project is marked **autostart failed** in the dashboard. The list is kept in `autostart.json` in a per-user state directory outside the repo (mode `0600`, written atomically), and a corrupt file is refused rather than overwritten. New endpoints `GET /api/autostart` and `PUT /api/projects/:name/autostart`; new optional `CCFLEET_STATE_DIR`. (`lib/autostart.js`, `server.js`, `public/`)
- **Per-project settings** — a **Settings** button on each project row and session card overrides `CLAUDE_MODEL`, `CLAUDE_EFFORT`, and `CLAUDE_SKIP_PERMISSIONS` for that project. Each field defaults to the global value; **Save & reload** applies it to a running session. Projects that will run without permission prompts show a red **prompts off** badge. Overrides are stored in `project-settings.json` in the state directory, not in the repo, so a cloned repo cannot turn off prompts for itself. New endpoints `GET /api/settings` and `PUT /api/projects/:name/settings`. (`lib/projectSettings.js`, `lib/claude.js`, `lib/tmux.js`)
- **New repo** — creates `GIT_ROOT/<name>` and runs `git init`. No remote is added. New endpoint `POST /api/projects`. (`lib/repos.js`)
- **Clone repo** — runs `git clone` from an `https://`, `ssh://`, or `git@host:owner/repo` URL in the background and shows progress in the project list. A name that already exists in `GIT_ROOT` is refused with a 409 and nothing on disk is touched; the message says to remove the old folder or clone by hand into another name. `file://`, `http://`, `ext::`, local paths, and URLs with embedded credentials are refused. git runs with prompts disabled and `GIT_ALLOW_PROTOCOL=https:ssh`. New endpoints `POST /api/projects/clone` and `GET /api/clones`. (`lib/repos.js`)
- Creating or cloning a repo clears autostart entries and settings left under that name by a deleted repo.
- **Project roots** — `CCFLEET_ROOTS=key=path,...` adds project folders alongside `GIT_ROOT`, each shown as its own group in the dashboard. Name them however you like: per client, home and office, side projects. With two or more roots the dashboard adds a root switcher, per-root groups with a **Root settings** dialog (display name plus root-level model, effort and permission prompts), root chips on session cards, and a root picker in New repo and Clone repo. Settings now layer `.env` → root → project, and each Default label names its source. `GIT_ROOT` projects keep their session names, autostart entries and settings, so existing installs need no migration. Sessions in other roots are named `<key>-<project>`. A root may sit inside another (the outer root skips that folder); two roots may not share one. An unreadable root shows an error in its group without hiding the others, and `/health` reports each root by key. New endpoints `GET /api/roots` and `PUT /api/roots/:key/settings`; project routes take an optional `?root=` (or `root` in POST bodies) that defaults to `GIT_ROOT`. (`lib/roots.js`, `lib/rootSettings.js`, `lib/projects.js`, `lib/tmux.js`, `server.js`, `public/`)
- Projects whose tmux session names would collide (`work-api` in the default root and `api` in root `work`, or `a.b` and `a_b`) show a **name clash** badge and cannot start until one is renamed.
- **Log rotation** — with `LOG_FILE` set, ccfleet writes its log itself and rotates it at `LOG_MAX_SIZE_MB` (default 10), keeping `LOG_MAX_FILES` (default 5). Log files are mode `0600`. The launchd and systemd installers now set `LOG_FILE` and send stdout to `ccfleet-stdout.log`, which only catches output from before the logger starts. Previously nothing rotated `ccfleet.log`. (`lib/logFile.js`, `lib/logger.js`, `scripts/`, `launchd/`)
- `RATE_LIMIT_PER_MINUTE` sets the API rate limit, and rate-limit trips are now logged as `rate_limit_tripped`.
- **`claude_auth` check in `/health`** — runs `claude auth status` and reports the login method. Status is `ok` for a claude.ai subscription login, `degraded` for a `claude setup-token` token or API key, and `fail` when there is no readable login. Tokens and API keys cover model calls only, so sessions start but never show up in Remote Control and lose the claude.ai MCP connectors. The CLI's email and org fields are dropped before the response is built. The check can't detect an expired login. (`lib/health.js`)

### Changed
- Claude Code's startup dialogs (folder trust, release notices) now show as **needs input** instead of idle.
- The dashboard stops polling while its tab is hidden and refreshes as soon as it is shown again.
- On screens 520px wide or less, the CPU, memory and disk stats move to their own line so the top bar no longer overflows.
- The **prompts off** badge is an outline instead of solid red, since most installs run every session that way.
- The API rate limit rises from 120 to 600 requests a minute per IP. Each dashboard tab polls about 72 times a minute, so two open tabs used to hit the old limit.
- Autostart no longer retries errors that waiting cannot fix (a session-name clash, an unknown root); they are marked failed on the first attempt.
- `/health` `git_root` reports `degraded` when only some roots are readable.
- State directory handling and atomic JSON writes move from `lib/autostart.js` to `lib/stateDir.js`, shared by autostart and per-project settings. Toggling autostart to the value it already has no longer rewrites the file.

### Documentation
- **Claude login** — the README explains which login sessions need, where the CLI stores it on an SSH-only machine, and why `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY` must stay out of ccfleet's `.env`. `docs/ENV_VARS.md` lists both under "Variables that must not be set", and the runbook gains entries for `claude_auth: fail` and `claude_auth: degraded`.

### Fixed
- The Docker image now includes `git`. Without it, new and cloned repos, git status and names taken from the git origin failed in the container.
- The `docker pull` commands in the release notes named a tag that does not exist (`v0.9.6` instead of `0.9.6`) and an image name with capital letters, which Docker rejects.
- **Trust prompt on first start under a symlinked root** — Claude resolves symlinks before it looks up trust and history, while ccfleet used the path from `.env`. With `~/git` linked to another disk, every new project stopped at the trust dialog, the detail page read the wrong history folder, and a rename left Claude's history behind. ccfleet now uses the real path. (`lib/claude.js`, `lib/projectDetail.js`, `lib/rename.js`)
- A rename no longer splits transcript lines that contain U+2028 or U+2029.
- A working session in a narrow pane, where the footer is cut to `esc to …`, was shown as idle and could be sent a scheduled prompt.
- **Reload works again** — it asked tmux for the pane with a session target and failed with "can't find pane". (`lib/tmux.js`)
- **Scheduled prompts no longer type into a draft** — a run now counts text typed into the input box, and not yet sent, as busy. Before, the prompt was appended to the draft and both were submitted. Claude Code's dimmed suggested prompt is told apart from real text. (`lib/paneState.js`)

## [0.9.6] — 2026-09-19

### Fixed
- **`spawn tmux ENOENT` on every `/api/sessions` request under Docker** — the runtime image had no tmux client. The server shells out to the tmux *client* to list and manage sessions; the tmux *server* runs on the host and is reachable via socket bind-mount. Added `apk add --no-cache tmux` to the runtime stage. (`Dockerfile`)
- **Docker healthcheck reported `healthy` while all requests 500'd** — both the `Dockerfile` `HEALTHCHECK` and `docker-compose.yml` probed `/healthz`, which only confirms the process is alive. Changed both to probe `/readyz`, which also verifies that tmux and `GIT_ROOT` are reachable before reporting ready. (`Dockerfile`, `docker-compose.yml`)
- **Fresh clone crash-looped on `Cannot find module 'dotenv'` after `install-launchd.sh`** — the script started the service without first installing Node dependencies, so every boot attempt failed with `MODULE_NOT_FOUND` until `npm ci` was run by hand. The script now detects a missing `node_modules` directory and runs `npm ci --omit=dev` as the target user before installing the LaunchDaemon. (`scripts/install-launchd.sh`)
- **Three moderate npm vulnerabilities** — `qs` 6.15.2 → 6.16.0 (array-limit bypass and DoS via attacker-controlled `isBuffer`), `express` 4.22.2 → 4.22.3, `body-parser` 1.20.6 → 1.20.8, `side-channel` 1.1.0 → 1.1.1. (`package-lock.json`)

### Documentation
- **README clarifies that Docker requires a Linux host** — on macOS the container runs inside a VM that cannot reach the host tmux server or `claude` binary. macOS users should use the Node direct or launchd paths. (`README.md`)

## [0.9.5] — 2026-08-11

### Fixed
- **`.env` editor silently discarded every save under Docker** — `docker-compose.yml` mounted `GIT_ROOT` with `read_only: true`, but the editor (`PUT /api/projects/:name/env`) writes into each project directory and appends `.env` to its `.gitignore`. Every save failed with `EROFS`, hit the generic 500 handler, and lost the edit with nothing to indicate the container mount was the cause. The mount is now writable, with a comment recording why it has to be. (`docker-compose.yml`)
- **Docker image no longer built** — `npm install -g npm@latest` was unpinned, so the build broke on its own the day npm 12 shipped: npm 12 requires Node >= 22 and refuses to install on `node:20-alpine`. Nothing in the repo had changed. The base image moves to `node:22-alpine` (Node 20 reached end of life in April 2026) and the global npm upgrade is dropped rather than re-pinned. CI and the security workflow move to Node 22 to match. (`Dockerfile`, `.github/workflows/`)
- **Six CVEs (1 critical, 5 high) in the runtime image** — all of them inside npm's own bundled dependencies under `/usr/local/lib/node_modules/npm`, not in ccfleet's dependency tree. The runtime stage only runs `node server.js` and dependencies are copied in from the deps stage, so `npm` and `npx` are deleted from the final image. This removes the whole class of finding, shrinks the image, and leaves a compromised container with no package manager. (`Dockerfile`)
- **`brace-expansion` and `body-parser` advisories** — `brace-expansion` 5.0.6 → 5.0.9 (three DoS advisories; dev-only, arrives through eslint) and `body-parser` 1.20.5 → 1.20.6 (size enforcement silently disabled on an invalid limit value; ships in the production image). Lockfile only. Supersedes dependabot PR #8, which covered neither fully. (`package-lock.json`)
- **Missing timeout on the ttyd `pkill` shell-out** — every other `execFile` call sets one; this one could hang indefinitely. Now bounded at 5s. (`server.js`)

### Changed
- **Frontend builds DOM nodes instead of interpolating into `innerHTML`** — `renderSessionCard` and `renderProjectRow` now use `createElement`/`textContent`. The previous escaping was correct, but it depended on `escapeHtml` being applied at every interpolation point with nothing to catch an omission, and `current_command` reaches the browser straight from tmux. `escapeHtml` is removed so it cannot be partially reapplied alongside the new pattern. (`public/app.js`)
- **CI runs on pull requests instead of every branch push** — the five-job matrix previously ran twice per branch push and a third time on main after merge, with test, lint, and audit each doing their own checkout and `npm ci` for about three seconds of work. Those collapse into one `verify` job sharing a single `npm ci`; concurrency cancels superseded PR runs; the Docker job always reports but only builds when an image input changed, and now smoke-tests `/healthz` rather than only proving the build succeeded. CVE scanning moves to a weekly schedule plus any PR touching dependencies or the Dockerfile — scanning per-commit turned unrelated PRs red the morning a base-image CVE dropped, and scanned nothing during a quiet week. (`.github/workflows/`)
- **`SECURITY.md` states that authentication is out of scope** — access control is the operator's responsibility via Cloudflare Access, nginx, or equivalent. An unproxied ccfleet reachable from an untrusted network is fully compromised: every API route, including the `.env` editor and the process-restart endpoint, is available to anyone who can open a TCP connection to it. Findings that amount to "ccfleet should authenticate users" are working as designed; findings about how ccfleet behaves *behind* a proxy remain in scope.

### Added
- **Git hooks** (`.githooks/`, installed with `scripts/install-hooks.sh` via `core.hooksPath` so they stay version-controlled). `pre-commit` checks staged secrets and `.env` files, conflict markers, files over 1MB, `console.log` in production paths, `TODO` comments, `.only()` in tests, `package.json`/lockfile drift, shellcheck, ESLint on staged files, and the full test suite. `pre-push` blocks direct pushes to `main` and runs lint and tests. Plain bash, no new dependencies, portable to the bash 3.2 that stock macOS ships. Hooks are fast feedback, not enforcement — `--no-verify` bypasses them, so the PR run stays authoritative. Documented in `README.md`.
- **Tests pinning the tmux command-injection boundary** — tmux joins the argv returned by `buildClaudeCommand` into one string and runs it through `$SHELL -c`, which makes the `[a-zA-Z0-9._-]` allow-list the only thing preventing injection. Fifteen metacharacter payloads are now asserted against remote-control names, `CLAUDE_MODEL`, and `REMOTE_CONTROL_PREFIX`, plus an assertion that every emitted token is safe to join. Relaxing that regex now fails the suite. Suite grows from 82 to 86 tests. (`test/claude.test.js`)

## [0.9.4] — 2026-06-15

### Fixed
- **Session history did not resume for projects with dots in their directory name** — `encodeProjectPath` translated only `/` to `-`, but the Claude CLI also translates `.` to `-` when bucketing project history under `~/.claude/projects/`. Projects such as `PropagateHosting.com` never matched their on-disk history directory, so `hasExistingSession` always returned `false`, `--continue` was never passed, and every session launched fresh. Pins in the Claude desktop app pointed at orphaned conversations, producing the "spins when prompted" symptom. Encoding now mirrors the CLI: both `/` and `.` map to `-`. (`lib/claude.js`, `test/claude.test.js`)
- **Dockerfile pulls patched alpine packages at build time** — `apk -U upgrade --no-cache` runs in both build stages so CVE-2026-45447 (openssl heap use-after-free in `PKCS7_verify`) is patched on top of the `node:20-alpine` base, which still ships `libcrypto3`/`libssl3` 3.5.6-r0. (`Dockerfile`)

## [0.9.3] — 2026-06-01

### Added
- **.env editor** — read, edit, and save `.env` files for each project directory directly from the dashboard. Save-and-reload restarts the active session in place via `tmux respawn-pane -k` so new variables take effect without losing the tmux session. (`server.js`, `lib/projects.js`, `public/app.js`, `public/index.html`)
- **Docker support** — multi-stage `Dockerfile`, `docker-compose.yml`, and `.dockerignore`. Container reuses the built-in `node:20-alpine` `node` user (UID 1000) so it matches the host's tmux socket owner. `TMUX_TMPDIR=/tmp/tmux-1000` and `TRUST_PROXY=172.16.0.0/12` are documented for container deployments.
- **CI pipeline** — GitHub Actions workflow runs tests, ESLint, `npm audit`, Trivy container scan, and a Docker build on every push/PR. All third-party actions pinned to commit SHAs.
- **ESLint** — flat config with `@eslint/js` recommended rules and project-specific overrides. `npm run lint` enforces style locally and in CI.

### Fixed
- **HIGH — `javascript:` URI injection via `window.open`** — `REMOTE_CONTROL_URL` and `TTYD_URL` are now validated against `^https?://` at the API boundary and again in the frontend before every `window.open` call. (`server.js`, `public/app.js`)
- **MODERATE — ttyd credential leak in process environment** — `bin/start-ttyd.sh` now unsets `BASIC_AUTH_USER` and `BASIC_AUTH_PASS` before `exec`, so they are not visible in the ttyd process environment.
- **MODERATE — `trust proxy` misconfigured under Docker** — `TRUST_PROXY` env var (default: `loopback`) controls Express's trust setting so `req.ip` and rate limiting work correctly behind a reverse proxy. Documented Docker (`172.16.0.0/12`) and reverse-proxy examples.
- **MODERATE — Docker UID/TMUX_TMPDIR mismatch** — image pins to the existing `node` user (UID 1000) and `TMUX_TMPDIR` is set so the host's tmux socket bind-mount works.
- **.env editor hardening** — temp file written with `mode: 0o600` and a random suffix, then atomically renamed over the target; null bytes stripped; 64KB size cap; filename validated against an allow-list to prevent path traversal.
- **`.env` button for projects with dots in their name** — frontend now URL-encodes the project name segment so `PropagateHosting.com` no longer breaks the route.
- **`listSessions` handles tmux socket missing in CI** — returns `[]` instead of throwing when tmux is not installed or no server is running.
- **Restart confirmation dialog warns about service-manager dependency** — clarifies that ccfleet only comes back automatically if launchd or systemd is supervising it.

### Changed
- **`SECURITY.md`** documents the Docker tmux socket bind-mount risk and mitigations.
- **`server.js`** elevates the "basic auth disabled" startup message from `info` to `warn` so it surfaces in monitoring dashboards.

## [0.9.2] — 2026-05-30

### Fixed
- **Accurate memory stats on macOS** — `os.freemem()` overcounts by reporting compressed pages at pre-compression size, producing figures like "15GB used" on an 8GB machine. Now uses `vm_stat` (wired + active + compressor pages) for the real physical footprint. Color coding uses `sysctl vm.memory_pressure` (0=normal, 1=warning, 2=critical) rather than a raw percentage, since macOS manages memory aggressively and a high percentage without swap pressure is not a problem.
- **Accurate memory stats on Linux** — was reading `MemFree` from `/proc/meminfo`; now reads `MemAvailable`, which includes reclaimable page cache and gives the correct "memory a new process can actually use" figure.

## [0.9.1] — 2026-05-30

### Added
- **System resource stats in header** — CPU load, RAM used/total, and disk used/total displayed as color-coded indicators (green < 70%, yellow 70–89%, red ≥ 90%). Sourced from `os.loadavg`, `os.freemem`, and `fs.statfs` with no new dependencies. Updates on every 5-second poll via `GET /api/system/resources`.

### Fixed
- **CSP `upgrade-insecure-requests` removed** — Helmet adds this directive by default, which caused browsers to silently rewrite sub-resource requests (CSS, JS, images) from HTTP to HTTPS. On plain-HTTP deployments (local network, Cloudflare Tunnel) this broke the entire UI. TLS is handled externally.
- **Restart confirmation dialog** — Clicking Restart now shows a warning that the process will only come back automatically if launchd or systemd is managing it. The confirm button label also changes dynamically between "Kill" (session) and "Restart" (ccfleet).

### Changed
- `docs/ENV_VARS.md` — `REMOTE_CONTROL_PREFIX` default corrected from `MacMini` to `os.hostname()`
- `docs/spec.md` — example command updated to use generic `mymachine-` prefix
- `pm2` removed from `devDependencies` (was a low-severity ReDoS CVE); launchd and systemd are the documented production service managers

## [0.9.0] — 2026-05-29

### Added
- **systemd install script** (`scripts/install-systemd.sh`) — Linux support alongside the existing macOS launchd setup
- **Helmet** security headers on all responses: `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`
- **CSRF protection** on all three system control endpoints (`/api/system/reload`, `/api/system/restart`, `/api/system/ttyd/restart`) — rejects requests without `Content-Type: application/json`
- **Global crash handlers** — `unhandledRejection` and `uncaughtException` now emit a structured fatal log before the process exits, rather than exiting silently
- **IP logging** on system control actions (`restart_requested`, `ttyd_restart_requested`)
- **Integration tests** (`test/server.test.js`) for all HTTP routes: health, config, projects, session validation, CSRF protection, cache headers
- **Auth unit tests** (`test/auth.test.js`) covering all `buildAuth()` branches
- **MIT `LICENSE`** file
- **`CHANGELOG.md`** (this file)
- `REMOTE_CONTROL_PREFIX` startup validation — process exits with a clear error if the value contains shell metacharacters
- `REMOTE_CONTROL_PREFIX` defaults to `os.hostname()` instead of the hardcoded string `MacMini`

### Changed
- `--dangerously-skip-permissions` is now **opt-in** via `CLAUDE_SKIP_PERMISSIONS=true` in `.env` — disabled by default
- `CLAUDE_MODEL` and `CLAUDE_EFFORT` are now configurable via `.env` (defaults: `claude-sonnet-4-6`, `medium`)
- `pm2` moved from `dependencies` to `devDependencies` — it is not required to run the server; launchd (macOS) and systemd (Linux) are the production service managers
- `/api/config` route moved before `express.static` middleware — prevents a static file from accidentally shadowing the route
- `probeGitRoot` in `lib/health.js` now uses `fs.access(R_OK)` instead of `fs.stat` — correctly detects permission failures, not just existence
- Claude binary health probe changed from `which claude` to `claude --version` — more reliable across shell configurations
- `listSessions` in `lib/tmux.js` now validates each session name and silently skips any entry that fails the `isValidSessionName` check
- Error handler in `server.js` logs `err.message` and `err.code` only — stack traces dropped from the structured log field to avoid leaking internal paths
- `timeSince` in `public/app.js` returns `'unknown'` for unparseable dates instead of an empty string
- Available projects empty state now shows `'All projects have active sessions.'` when all projects are running, vs `'No projects found in GIT_ROOT.'` when the project list itself is empty
- `createSessionSchema` uses `.strict()` — extra fields in the request body now return 400 instead of being silently stripped

### Fixed
- Hardcoded username and home paths (`dougeubanks`) removed from committed `launchd/*.plist` templates and `scripts/install-launchd.sh`; the install script now generates service files dynamically from the invoking user's account
- Dead code `pendingButtons: new Set()` removed from `public/app.js` state object
- Test isolation: `test/claude.test.js` now pins `REMOTE_CONTROL_PREFIX` and clears `CLAUDE_SKIP_PERMISSIONS`/`CLAUDE_MODEL`/`CLAUDE_EFFORT` before any test runs, so results are not affected by the developer's local `.env`
