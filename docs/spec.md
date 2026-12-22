# Claude Code Fleet Manager

A lightweight, self-hosted web dashboard for managing Claude Code CLI sessions across multiple git projects on a remote always-on machine (M1 Mac Mini). Built for personal use over a private VPN.

## Working Name

`ccfleet` — short, types fast, doesn't collide with anything obvious. Replace if you prefer.

## Why This Exists

Running an always-on Mac Mini as a remote Claude Code host works great over SSH + tmux, but managing multiple per-project sessions from a phone is awkward. Anthropic's native Remote Control handles *interaction* with existing sessions beautifully but cannot start new sessions. This tool fills that specific gap: a phone-friendly web UI to list git projects, see which have active sessions, and start/stop/rename them — then deep-link into Remote Control or a browser terminal for the actual chat.

## Goals

- **Spin up Claude Code sessions in any project under `~/git/` from a phone browser**, in one tap.
- **Spin them down** just as easily, with a confirmation step to prevent fat-finger accidents.
- **See at a glance** which projects have active sessions, when they were started, and roughly what Claude is doing (idle vs. running).
- **Deep-link to interaction surfaces** — Anthropic's Remote Control (preferred) or a browser-embedded terminal as a fallback.
- **Be safe to expose on a private network** behind a VPN, with basic auth as defense in depth.
- **Survive reboots** — run as a system service that comes up automatically.

## Non-Goals

- **Not** a Claude Code wrapper or harness. This tool never touches OAuth tokens, never proxies API requests, never spoofs Claude Code's telemetry. It spawns the real `claude` binary as a subprocess and that's it. (See "Compliance Notes" below.)
- **Not** a replacement for Remote Control. If Remote Control covers the interaction, this tool's job ends at "session is running."
- **Not** multi-tenant. Single user, single machine.
- **Not** an editor. File viewing/editing belongs in a real IDE or CloudCLI; this is a fleet manager, not a workbench.
- **No automation of `claude -p` runs.** Sessions are started attached to tmux for a human to drive. Headless batch runs are out of scope and would push toward the "unusual traffic patterns" that Anthropic's ToS calls out.

## Target Environment

- **Host:** M1 Mac Mini, 8GB RAM, macOS, always-on
- **Network:** Accessible only over pfSense VPN (no public exposure)
- **Runtime:** Node.js 20+ via Homebrew
- **Dependencies:** `tmux`, `claude` CLI, optionally `ttyd` for embedded terminal
- **Project layout:** All git repos live as direct children of `~/git/` (e.g., `~/git/bookmarkminder`, `~/git/nannylaura.com`)

## Compliance Notes

This is the part to get right. Read carefully:

- This tool **must** invoke the real `claude` binary via subprocess. Never extract OAuth tokens, never call the Anthropic API directly with subscription credentials, never modify or proxy Claude Code's network traffic.
- This tool **must not** spawn unattended `claude -p` runs in a loop, batch jobs across many projects in parallel, or any other pattern that would generate non-human-paced traffic.
- This tool is for a **single user managing their own sessions on their own machine**. It is not a service offered to others. Do not add multi-user support.
- Architecturally equivalent to running `claude` inside `tmux` and attaching via `ttyd` — both already-accepted patterns. The web UI is just a process manager and a deep-link launcher.
- Reference: https://code.claude.com/docs/en/legal-and-compliance

## Architecture

```
┌─────────────────────────────────────────────────────┐
│ Phone or laptop browser (over pfSense VPN)          │
└────────────────────────┬────────────────────────────┘
                         │ HTTPS (self-signed or HTTP)
                         ▼
┌─────────────────────────────────────────────────────┐
│ Express server on Mac Mini, port 3001               │
│                                                     │
│  GET  /api/projects       scan ~/git for repos      │
│  GET  /api/sessions       tmux ls + parse           │
│  POST /api/sessions       tmux new-session          │
│  DEL  /api/sessions/:n    tmux kill-session         │
│  GET  /api/status/:n      pane current command      │
│                                                     │
│  Static frontend at /                               │
└────────────────────────┬────────────────────────────┘
                         │ shell-out
                         ▼
┌─────────────────────────────────────────────────────┐
│ tmux sessions, one per active project               │
│   bookmarkminder    running `claude`                │
│   nannylaura_com    running `claude`                │
│   propagate_iac     idle (shell prompt)             │
└─────────────────────────────────────────────────────┘
                         │ optional
                         ▼
┌─────────────────────────────────────────────────────┐
│ ttyd on port 7681 for browser terminal attach       │
│   (fallback when Remote Control is not enough)      │
└─────────────────────────────────────────────────────┘
```

## Stack

- **Backend:** Node.js + Express. No TypeScript for v1 — keep the surface area small.
- **Process control:** `child_process.execFile` (not `exec` — avoid shell interpolation).
- **Frontend:** Single `index.html` with vanilla JS + a small CSS file. No build step. Alpine.js is acceptable if reactivity gets painful, but Vue/React are overkill.
- **Auth:** `express-basic-auth` with a single user/pass loaded from env vars.
- **Process supervisor:** macOS launchd LaunchDaemons (`launchd/com.ccfleet.plist`, `launchd/com.ccfleet.ttyd.plist`). Installed via `sudo bash scripts/install-launchd.sh`. Services start at boot, before user login, and restart automatically on exit.

## Data Model

There is no database. Apart from ccfleet's own settings and event history in the state directory, truth lives in two places:

1. **Filesystem:** What directories exist under `~/git/`?
2. **tmux:** What sessions are running, and what command is in each pane?

The server is stateless. Restart it and it picks up exactly where things were.

Project name convention: tmux session name = project directory name with `[^a-zA-Z0-9_-]` replaced by `_`. Display name = original directory name. Keep a small in-memory mapping or recompute on each request.

## API Specification

### Roots and project identity

Projects live in one or more **roots**, configured in `.env`: `GIT_ROOT` is the root with key `default`, and `CCFLEET_ROOTS=key=path,...` adds more. A project is identified by its root key and folder name.

- **Project key.** State files and responses use a single string: the bare name for the default root (`api`), `<root>/<name>` for any other (`client-1/api`). Project names cannot contain `/`, so the two forms never collide and state files written before roots existed stay valid.
- **Session name.** Default root: the project name with characters outside `[a-zA-Z0-9_-]` replaced by `_`, as before. Other roots: `<root>-` plus that. Session names may be up to 96 characters.
- **Remote Control name.** Default root: `<prefix>-<origin repo>`, as before. Other roots: `<prefix>-<root>-<origin repo>`.
- **Choosing the root in a request.** Routes under `/api/projects/:project_name/...` take `?root=<key>`; `POST /api/sessions`, `POST /api/projects` and `POST /api/projects/clone` take a `root` body field. Both default to `default`, so clients written before roots existed work unchanged. An invalid root key is 400 (`code: INVALID_ROOT`); a well-formed key that is not configured is 404 (`code: UNKNOWN_ROOT`), and so is omitting the root when there is no `GIT_ROOT`.
- **Nesting.** A root may sit inside another. The outer root leaves out any folder that is or holds another root, and requests for that folder as a project of the outer root return 400 `PROJECT_IS_ROOT`. Two roots may not share a folder.
- **Clashes.** If two projects map to one tmux session name (`work-api` in the default root and `api` in root `work`, or `a.b` and `a_b`), both are listed with `session_conflict: true` and `POST /api/sessions` refuses both with 409 `SESSION_NAME_CONFLICT`. Autostart records them as failed without retrying.

### `GET /api/roots`

**Response:**
```json
{
  "roots": [
    { "key": "default", "display_name": "Home", "path": "~/git", "is_default": true, "color": 0, "overrides": {} },
    { "key": "client-1", "display_name": "Client 1", "path": "~/clients/one", "is_default": false, "color": 1, "overrides": { "effort": "high" } }
  ],
  "defaults": { "model": "claude-sonnet-4-6", "effort": "medium", "skip_permissions": false }
}
```

Roots are in config order. `display_name` falls back to `Default` for the default root and to the key for others. `path` abbreviates the home directory to `~`. `color` is an index into a six-color palette by position, never derived from the name.

### `PUT /api/roots/:root_key/settings`

Sets a root's display name and defaults. Requires `Content-Type: application/json`. All four keys are required; `null` means "use the built-in name" or "inherit from `.env`".

**Request:**
```json
{ "display_name": "Client 1", "model": null, "effort": "high", "skip_permissions": null }
```

- `display_name`: 1–40 characters after trimming, no control characters. `model`, `effort`, `skip_permissions`: same rules as project settings.
- 400 for an invalid key or body, 404 for a root that is not configured (unless every value is `null`, so settings of a removed root can be cleared), 415 without JSON, 500 with `code: ROOTS_FILE_INVALID` when the state file is corrupt.
- 200: `{ "root": "client-1", "settings": { ...non-null values... } }`. Logged as `root_settings_updated`; at `warn` when prompts are turned off.
- Stored in `roots.json` in the state directory: `{ "version": 1, "roots": { "<key>": { "display_name"?, "model"?, "effort"?, "skip_permissions"? } } }`. Paths are never stored here.

### `GET /api/projects`

Returns the git projects in every root.

**Response:**
```json
{
  "projects": [
    { "name": "bookmarkminder", "root": "default", "key": "bookmarkminder", "session_name": "bookmarkminder", "has_git": true, "session_conflict": false, "task_alert": null },
    { "name": "api", "root": "client-1", "key": "client-1/api", "session_name": "client-1-api", "has_git": true, "session_conflict": false, "task_alert": "missed" }
  ],
  "root_errors": []
}
```

A "project" is any direct child directory of a root that contains a `.git/` entry (file or directory, to support worktrees). A root that cannot be read is listed in `root_errors` by key and its projects are omitted; the request fails with 500 only when no root can be read. Projects still being cloned are left out. `task_alert` is `failed` or `missed` when a [scheduled task](#scheduled-tasks) of the project is, else `null`; `GET /api/sessions` has it too.

### `GET /api/sessions`

Returns active tmux sessions, joined against the project list.

**Response:**
```json
{
  "sessions": [
    {
      "session_name": "bookmarkminder",
      "project_name": "bookmarkminder",
      "root": "default",
      "key": "bookmarkminder",
      "session_conflict": false,
      "started_at": "2026-05-28T09:14:22Z",
      "current_command": "claude",
      "status": "active",
      "last_activity_at": "2026-05-28T11:02:09Z",
      "pane_pid": 4242,
      "activity": { "state": "idle", "detail": null, "done_at": "11:02 AM", "source": "hook", "since": "2026-05-28T11:02:09.120Z", "reason": "completed" }
    }
  ]
}
```

`status` is one of:
- `active` — pane is running `claude` (or `node`, since claude spawns node)
- `idle` — pane is a shell prompt (claude has exited)
- `unknown` — pane command couldn't be determined

`last_activity_at` is tmux's last-output time for the session's window, or `null`.

`activity` is what claude is doing, read from the bottom 40 lines of the pane (`lib/paneState.js`):
- `state`: `needs_input` (a permission prompt, plan approval or multiple-choice question is on screen), `working` (the footer shows "esc to interrupt"), `idle` (waiting for a prompt), `exited` (`status` is `idle`), or `unknown` (`status` is `unknown`, or the pane couldn't be read).
- `detail`: for `needs_input`, the question line; for `working`, the spinner line. At most 160 characters, control characters removed. Otherwise `null`.
- `done_at`: for `idle`, the clock time from claude's last "done" line, as claude printed it. Otherwise `null`.

Claude Code's screen is not a documented interface, so unmatched text reads as `idle` rather than a guess.

With the [Claude Code hook](#event-feed) installed, `state` comes from what claude last reported:
- `source`: `hook`, or `pane` when the state was read from the screen as above.
- `since`: when that state began, for `hook`. Otherwise `null`.
- `reason`: the reason code of the event behind the state, for `hook`. Otherwise `null`.

`detail`, `done_at` and `plan` always come from the pane. The pane also decides `state` when no event has been seen since ccfleet started, and when the screen shows that an event was missed (`lib/sessionStatus.js`):
- Reported working, but the working footer is gone and the pane has printed nothing for 30 seconds. Any state reported as working ends after 12 hours.
- Reported as needing input, but the working footer is back, or the pane has kept printing for over a minute after the event.
- Reported idle or working, but a dialog is on screen. A dialog replaces the input box, so a reply that merely asks "Do you want to proceed?" does not count.
- Reported idle, but the working footer is showing and the pane is printing.

A report belongs to a tmux session when it came from the process in its pane (`pane_pid`), or from a claude whose parent is that process. Another claude in the same folder, such as a `claude -p` job, does not change the session's state.

### `POST /api/sessions`

Starts a new tmux session running `claude` in a project directory.

**Request:**
```json
{ "project_name": "bookmarkminder" }
```

**Behavior:**
- 404 if `~/git/<project_name>` does not exist
- 409 if a tmux session with the sanitized name already exists
- 201 on success with the session record in the same shape as `/api/sessions`

**Implementation:**
```
tmux new-session -d -s <safe_name> -c ~/git/<project_name> \
  'claude --dangerously-skip-permissions [--continue] \
   --model claude-sonnet-4-6 --effort medium \
   --remote-control mymachine-<originProjectName>'
```

- `originProjectName` is the last path segment of the `git remote get-url origin` URL with any trailing `.git` stripped (e.g. `https://github.com/RealDougEubanks/ClaudeMarketplace` → `ClaudeMarketplace`). If the project has no `origin` remote, the directory basename is used.
- `--continue` is included only when `~/.claude/projects/<encoded-path>/` exists and contains at least one `.jsonl` file. Including `--continue` against a fresh project causes claude to exit at startup, so the existence check is mandatory.
- The derived `originProjectName` is validated against `[a-zA-Z0-9._-]+` before being passed as a flag value.
- Before launching, ccfleet writes `~/.claude.json` to mark `projects[<real-path>].hasTrustDialogAccepted = true` for the project, with symlinks in the path resolved as Claude does. Without this, the first launch in a new project blocks indefinitely on claude's interactive workspace-trust dialog. Existing fields on the project entry are preserved.

### `DELETE /api/sessions/:session_name`

Kills the named tmux session.

**Behavior:**
- 404 if no such session
- 204 on success
- The frontend should require a confirmation step before calling this.

### `GET /api/autostart`

Returns the projects set to start whenever ccfleet starts, plus the outcome of the most recent startup run.

**Response:**
```json
{
  "projects": ["ops-support", "credential-config"],
  "last_run": {
    "started_at": "2026-09-29T15:09:10Z",
    "finished_at": "2026-09-29T15:09:31Z",
    "error_code": null,
    "results": {
      "ops-support": { "status": "started", "attempts": 1, "at": "2026-09-29T15:09:14Z" },
      "credential-config":  { "status": "failed", "attempts": 6, "error_code": "ENOENT", "at": "2026-09-29T15:09:31Z" }
    }
  }
}
```

- `last_run` is `null` until the startup run has begun.
- Result `status` is one of `started`, `already_running`, `missing` (the project is no longer in `GIT_ROOT`), or `failed`.
- `last_run.error_code` is set only when the list itself could not be loaded, in which case `results` is empty.
- 500 with `{ "error": "...", "code": "AUTOSTART_FILE_INVALID" }` (or `AUTOSTART_FILE_UNREADABLE`, `INVALID_STATE_DIR`) when the state file is corrupt, unreadable, or misconfigured.

### `PUT /api/projects/:project_name/autostart`

Turns autostart on or off for one project. Requires `Content-Type: application/json`.

**Request:**
```json
{ "enabled": true }
```

**Behavior:**
- 400 for an invalid project name, or a body that is not exactly `{ "enabled": <boolean> }`
- 415 without a JSON content type
- 404 when enabling a project that does not exist. Disabling always succeeds, so entries for deleted projects can be cleaned up.
- 422 when enabling would exceed 200 projects
- 500 with a `code` when the state file is corrupt or unreadable; the file is never overwritten in that case
- 200 on success: `{ "project_name": "...", "enabled": true, "projects": [ ...full sorted list... ] }`

**Startup behavior:** once the server is listening, ccfleet goes through the list one project at a time. It skips projects that already have a session and starts the rest with the same code path as `POST /api/sessions`. A failed start is retried after 2s, 5s, 15s, 30s, and 60s. If every attempt fails, that project is recorded as `failed` and the run moves on. Projects start one at a time because each start rewrites `~/.claude.json` to pre-trust the project. The run happens on every ccfleet start, including a restart from the dashboard, so a session you killed comes back after a restart if its toggle is on.

**Storage:** `autostart.json` in ccfleet's state directory: `~/Library/Application Support/ccfleet/` on macOS, `$XDG_STATE_HOME/ccfleet/` or `~/.local/state/ccfleet/` elsewhere, or `CCFLEET_STATE_DIR` if set. The directory is created `0700` and the file is written atomically with mode `0600`. Format: `{ "version": 1, "projects": ["name", ...] }`.

### `GET /api/settings`

Returns the global claude settings from the environment and every project's overrides.

**Response:**
```json
{
  "defaults": { "model": "claude-sonnet-4-6", "effort": "medium", "skip_permissions": false },
  "projects": {
    "ops-support": { "skip_permissions": true },
    "bookmarkminder": { "model": "claude-opus-5-5", "effort": "high" }
  }
}
```

A project with no overrides is absent from `projects`. A key missing from a project's entry inherits the default. 500 with `code` `SETTINGS_FILE_INVALID`, `SETTINGS_FILE_UNREADABLE`, or `INVALID_STATE_DIR` when the state file cannot be used.

### Keeping sessions running

With `keep_running: true` in a project's settings, a watchdog checks every 30 seconds. A session it has seen running that is gone is restarted after 10, 30, then 60 seconds. More than 3 stops in 10 minutes marks the project `failed` until it is started from ccfleet again. A session stopped with ccfleet's Kill (`DELETE /api/sessions/:name`) is never restarted. The detail response's `watchdog` field is `null` or `{ status: watching|restarting|failed|stopped_by_user, restarts, last_restart_at, error }`. The settings API's `remote_control_name` and `keep_running` fields may be omitted, which keeps their stored values.

### `PUT /api/projects/:project_name/settings`

Replaces one project's overrides. Requires `Content-Type: application/json`. All three keys are required; `null` means "inherit the default".

**Request:**
```json
{ "model": "claude-opus-5-5", "effort": null, "skip_permissions": true }
```

**Behavior:**
- `model` must match `[a-zA-Z0-9._-]+`, at most 64 characters. `effort` is one of `low`, `medium`, `high`, `highest`. `skip_permissions` is a boolean.
- 400 for an invalid project name, a missing or extra key, or a value of the wrong type or format
- 415 without a JSON content type
- 404 when setting overrides on a project that does not exist. Setting all three to `null` always succeeds, so entries for deleted projects can be cleared.
- 422 when a new entry would exceed 200 projects
- 500 with a `code` when the state file is corrupt or unreadable; the file is never overwritten in that case
- 200 on success: `{ "project_name": "...", "overrides": { ...non-null keys only... } }`
- Every change is logged as `settings_updated`; turning prompts off logs at `warn`.

**Effect:** overrides are applied by `POST /api/sessions`, autostart, and `POST /api/projects/:name/sessions/reload`. A running session keeps its old flags until it is reloaded or restarted. If the settings file is corrupt, session starts fail with a 500 and the file's error `code` instead of silently falling back to the defaults.

**Storage:** `project-settings.json` in the state directory, same permissions and atomic write as `autostart.json`. Format: `{ "version": 1, "projects": { "<name>": { "model"?: ..., "effort"?: ..., "skip_permissions"?: ... } } }`. It is deliberately not stored in the repo, so a cloned repo cannot enable `--dangerously-skip-permissions` for itself.

### `POST /api/projects`

Creates an empty repository: `mkdir GIT_ROOT/<name>` (not recursive) followed by `git init`. No remote, no commit. Requires `Content-Type: application/json`.

**Request:**
```json
{ "name": "new-agent" }
```

**Behavior:**
- `name` must start with a letter or digit, use only `[a-zA-Z0-9._-]`, and be at most 64 characters. 400 otherwise (`code: INVALID_PROJECT`).
- 409 with `code: PROJECT_EXISTS` when anything (folder, file, or symlink) already has that name. The existing entry is not touched. The check is the `mkdir` call itself, so two requests racing for one name cannot both succeed.
- Before `git init`, any autostart entry or settings overrides left under that name by an earlier, deleted repo are cleared.
- If `git init` or the cleanup fails, the new folder is removed and the error returned.
- 201 on success: `{ "project_name": "new-agent" }`

### `POST /api/projects/clone`

Starts a `git clone` in the background. Requires `Content-Type: application/json`.

**Request:**
```json
{ "url": "git@github.com:owner/repo.git", "name": "optional-folder-name" }
```

**Behavior:**
- `url` must be `https://host/path`, `ssh://[user@]host[:port]/path`, or `user@host:path`, printable ASCII with no spaces, at most 2048 characters. Refused with 400 and `code: INVALID_CLONE_URL`: `http://`, `file://`, local paths, `ext::` and other transports, hosts or users starting with `-`, a query string or fragment, and any user name or password in an HTTPS URL. Rejections are logged as `clone_url_rejected`.
- `name` defaults to the last path segment of the URL without `.git`, and follows the same rules as `POST /api/projects`.
- 409 with `code: PROJECT_EXISTS` when the folder already exists. git is not run and nothing on disk changes. The message tells the user to remove the old folder themselves or clone by hand into a different name; the dashboard offers neither.
- 429 with `code: CLONE_LIMIT` when three clones are already running.
- 202 on success with the job: `{ "project_name", "url", "status": "cloning", "started_at", "finished_at": null, "error": null }`

The job also carries `root` and `key`, and `GET /api/clones` jobs do too.

**Clone run:** the target folder is created first, then `git clone --quiet -- <url> <folder>` runs into it with `GIT_TERMINAL_PROMPT=0`, `GIT_ALLOW_PROTOCOL=https:ssh`, and `GIT_SSH_COMMAND=ssh -o BatchMode=yes` (unless the operator set their own `GIT_SSH_COMMAND`). The time limit is 30 minutes. On failure the folder is removed, then the job is marked `failed` with the last `fatal:` line from git (control characters stripped, at most 300 characters). While a clone runs, the project is left out of `GET /api/projects` and `POST /api/sessions` returns 409 for it. Clones are not resumed after a ccfleet restart; see the runbook.

### `GET /api/clones`

Lists clone jobs: running ones, plus finished or failed ones for 15 minutes after they end. Kept in memory only.

**Response:**
```json
{ "clones": [ { "project_name": "repo", "url": "https://github.com/owner/repo.git", "status": "failed", "started_at": "...", "finished_at": "...", "error": "fatal: repository 'https://github.com/owner/repo.git/' not found" } ] }
```

`status` is `cloning`, `done`, or `failed`.

### `GET /api/projects/:project_name/detail`

Everything the project detail page shows, for one project (`?root=` as for other project routes). Read-only: it never changes the session, the repo or Claude's files. 400 for an invalid name or root, 404 when the folder is gone.

**Response (abridged):**
```json
{
  "project": { "name": "app", "root": "default", "key": "default/app", "session_name": "app", "session_conflict": false },
  "session": { "status": "active", "started_at": "…", "last_activity_at": "…", "activity": { "state": "working", "detail": "…", "plan": { "five_hour_pct": 9, "seven_day_pct": 14 } } },
  "settings": { "model": "claude-opus-5-5", "effort": "medium", "skip_permissions": false },
  "overrides": {},
  "remote_control_name": "Host-app",
  "conversation": { "id": "uuid", "title": "…", "started_at": "…", "last_at": "…", "model": "…", "permission_mode": "default", "last_prompt": "…", "pr_links": [{ "number": 12, "url": "https://…" }], "tool_calls": 40, "errors": 2 },
  "usage": { "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cache_creation_tokens": 0, "partial": false },
  "agents": [{ "id": "a1", "name": "…", "type": "Explore", "description": "…", "model": "…", "status": "running|finished|stopped", "tool_calls": 3, "errors": 0, "last_action": "…", "steps": [], "tokens": { "input": 0, "output": 0 } }],
  "timeline": [{ "at": "…", "kind": "prompt|reply|tool|agent|error", "text": "…", "who": "main" }],
  "files": { "branch": "main", "total": 3, "files": [{ "path": "lib/a.js", "status": "M", "added": 3, "removed": 1 }] },
  "resources": { "process": { "cpu_pct": 4.2, "rss_bytes": 0, "processes": 3 }, "disk": { "bytes": 0, "measured_at": "…", "measuring": false } },
  "conversations": [{ "id": "uuid", "title": "…", "last_at": "…", "size_bytes": 0, "current": true }]
}
```

- `session` is `null` when no session is running or the session name clashes with another project. `conversation` and `usage` are `null` before the first conversation.
- Conversation data comes from Claude Code's session files in `~/.claude/projects/<encoded path>/`. The current conversation is the newest file, the one `claude --continue` opens. Tool calls are shown as a short label (the Bash description, a file path, a search pattern), never their full input. Text fields are stripped of control characters and capped at 200 characters. The timeline holds the newest 60 events: the main conversation plus the steps of running subagents.
- `terminal_preview` is the last 30 lines of the pane (control characters removed, spacing kept, 300 characters per line) when claude is running, else `null`. It comes from the same capture as `session.activity`.
- `pull_requests` covers the last three PRs the conversation opened, newest first: `{ number, url, status: { number, title, state: open|draft|merged|closed, checks: { passed, failed, pending, skipped } } | null, error: null|GH_MISSING|GH_FAILED|NOT_GITHUB, checking }`. Status comes from `gh pr view` on the ccfleet host, cached for 60 seconds and refreshed in the background, so the first request after a while returns the cached value or `checking: true`.
- `usage.partial` is true when the transcript is over 64 MB and only its last 8 MB were read.
- `files` lists up to 50 entries from `git status`, with line counts from `git diff --numstat HEAD`. `null` if git fails.
- `resources.process` sums CPU and resident memory over the pane's process tree (`ps`); `null` without a running session. `resources.disk` is `du -sk` of the folder, run in the background at most every 10 minutes; `bytes` is `null` until the first run finishes.
- `tasks` holds the project's [scheduled tasks](#scheduled-tasks), and `project.task_alert` is as in `GET /api/projects`.
- Each part fails on its own and comes back `null` (or empty), logged at debug level with no content.

### `POST /api/projects/:project_name/rename`

Renames a project folder within its root (`?root=` as usual). Body: `{ "new_name": "app2", "update_claude_name": true, "stop_session": false }`.

The steps, in order:
1. Back up `~/.claude.json` and every transcript into `<state dir>/rename-backups/<time>-<name>/` (APFS clones where possible). The last 10 backups are kept.
2. Rename the folder.
3. Move Claude's history folder (`~/.claude/projects/<encoded path>`) and rewrite each transcript line's `cwd` from the old path to the new one, keeping file times so `claude --continue` still picks the newest conversation.
4. Move the project's entry in `~/.claude.json`.
5. Repair git worktree links that hold the old path.
6. Move Start at boot, settings and scheduled prompts to the new key.

Paths are resolved through symlinks first, because Claude records real paths. Transcripts and `~/.claude.json` may hold both the real path and the one in `.env`; both are replaced. Step 3 also updates the project's lines in `~/.claude/history.jsonl`.

With `stop_session: true`, a running session is stopped before step 1 and started again after step 6. It is stopped only if claude is idle and the input box is empty, judged from the pane and from the status Claude records in `~/.claude/sessions/<pid>.json`. ccfleet waits up to 15 seconds for the process to exit before touching its files. If it cannot see the process at all, as in a container, it refuses. If the rename fails, the session is started again under the old name.

If step 2, 3 or 4 fails, the earlier steps are undone and the response is 500 with the backup location. With `update_claude_name` (default true) and a git origin whose repo name differs from both names, the new name is saved as the project's Remote Control name. Without an origin, the Remote Control name already follows the folder.

Refused with 409 while a session is running and `stop_session` is not set (`SESSION_RUNNING`), when the session is busy (`SESSION_BUSY`), when the new name's tmux session is already running, while either name is being cloned or renamed, when the new folder or its Claude history already exists, or when the new name's tmux session would clash with another project. 400 for an invalid or unchanged name or a project folder that is itself a symlink or that ccfleet runs from, 404 for a missing project, 503 (`SESSION_STOP_TIMEOUT`) if claude does not exit in time; the session is then stopped and nothing is renamed.

**Response:** `{ "project_name", "root", "key", "remote_control_name", "backup_dir", "history_moved", "transcripts_updated", "claude_json_updated", "ccfleet_state_moved", "worktrees_repaired", "session_stopped", "session_restarted" }`

### Scheduled prompts

Prompts typed into a project's running session on a cron schedule. Stored in `schedules.json` in the state directory (mode `0600`), at most 100.

- `GET /api/schedules` lists every schedule. `GET /api/projects/:project_name/schedules` lists one project's.
- `POST /api/projects/:project_name/schedules` with `{ "cron": "0 9 * * 1-5", "prompt": "…", "enabled": true, "start_if_stopped": false, "wait_minutes": 0 }` returns 201 and the schedule. 404 if the project folder is missing.
- `PUT /api/projects/:project_name/schedules/:id` takes any of those fields.
- `DELETE /api/projects/:project_name/schedules/:id` returns 204.
- `POST /api/projects/:project_name/schedules/:id/run` runs it now, with the same checks as a timed run, and returns `{ "result", "error_code" }`. A schedule with `wait_minutes` above 0 returns 202 with `{ "result": "queued" }` straight away; the outcome is recorded in `last_run`.

A schedule:
```json
{ "id": "3f9a0c1b2d4e", "project": "app", "cron": "0 9 * * 1-5", "prompt": "…", "enabled": true, "start_if_stopped": false, "wait_minutes": 0,
  "created_at": "…", "next_run_at": "…", "last_run": { "at": "…", "result": "sent", "error_code": null } }
```

- `cron` has five fields (minute hour day month weekday) with `*`, numbers, ranges, lists and `/n` steps, evaluated in the server's local time. An expression that never matches is refused.
- `prompt` has control characters removed and whitespace, including line breaks, collapsed to single spaces, since Enter would submit it early. At most 4000 characters after cleaning.
- A run sends only when claude is idle and its input box is empty. Text typed into the box and not sent counts as busy, so a scheduled prompt is never added to someone's draft. Claude Code's dimmed suggested prompt does not count; the pane is read with escapes (`capture-pane -e`) to tell the two apart.
- `wait_minutes` (0 to 120, default 0): how long a run waits for a busy session, checking every 30 seconds. 0 skips at once.
- `result` is `sent`, `skipped_busy` (claude is working, waiting for input, or has an unsent draft; `error_code` is `INPUT_DRAFT` for a draft, `WAIT_TIMEOUT` when `wait_minutes` ran out, `ALREADY_RUNNING` if the same schedule is still waiting), `skipped_no_session` (`SESSION_GONE` if it ended while waiting), `skipped_not_ready` (claude has exited, or a started session didn't show its input box within 90 seconds) or `failed`.
- With `start_if_stopped`, a run with no session starts one (with `--continue`), waits until claude is idle, then sends.
- Runs missed while ccfleet was stopped are not made up. Errors: 400 invalid input, 404 unknown schedule, 422 over the limit.

A schedule whose prompt was written by an agent also has `"agent": { "sender", "hop" }`. A `POST`, or a `PUT` that changes the prompt, counts as an agent's unless it carries the `Origin` header browsers send and no `X-Ccfleet-Sender`. It is refused with 403 (`AGENT_PROMPTS_OFF`, `HOP_LIMIT`) unless the project accepts prompts from agents. Each run of such a schedule is checked again, counted against the rate limits and marked like a sent prompt; a refusal is recorded as `failed` with the refusal's code. Saving a new prompt from the dashboard makes the schedule the user's. Schedules written before this field existed count as the user's.

### Scheduled tasks

Jobs that run outside ccfleet, from launchd, cron or systemd. Each one reports by writing `<state dir>/tasks/<id>.json`; the format is in [scheduledTasksSpec.md](scheduledTasksSpec.md). ccfleet only reads these files, at most every 2 seconds, and cannot run, pause or change a task.

#### `GET /api/tasks`

```json
{
  "tasks": [{ "version": 1, "id": "nightly", "project": "client-1/api", "name": "Nightly check", "description": "…", "scheduler": "launchd", "cron": "0 7 * * *", "grace_minutes": 30, "enabled": true, "last_run": { "started_at": "…", "finished_at": "…", "result": "ok", "summary": "…" }, "status": "ok", "next_run_at": "…", "project_found": true }],
  "invalid": [{ "file": "old.json", "error_code": "TASK_FILE_INVALID" }]
}
```

- `status` is `failed`, `missed`, `review`, `running`, `ok`, `waiting` (has not run yet) or `paused`. Tasks are listed in that order. There are at most 100, so the list is not paged.
- `project_found` is false when no listed project has that key. It stays true while the project's root cannot be read.
- `invalid` lists files that were not used: `TASK_FILE_INVALID`, `TASK_FILE_TOO_LARGE` (over 16 KB), `TASK_FILE_UNREADABLE` (also for symlinks), `TASK_ID_MISMATCH` or `TASK_LIMIT_REACHED`. Bad files never fail the request.
- Names, descriptions and summaries come from the task. Control characters are removed; markup is not, so show them as text.

### Prompts between agents

One session's agent can prompt another project's session. The MCP tools `send_prompt`, `wait_for_session` and `read_reply` use these endpoints. [coordinator.md](coordinator.md) covers setup, limits and what is not protected.

**Permission.** `agent_prompts: true` in a project's entry in `project-settings.json`, absent by default. Only `bin/ccfleet-agent-prompts.js`, run in a terminal on the host, turns it on. The API shows it in `overrides` and refuses to change it: a settings `PUT` with the field gets 403 `AGENT_PROMPTS_LOCKED`. It follows a rename, and is cleared when a repo is created or cloned under the name. While it is on, an agent's settings `PUT` that would turn permission prompts off gets 403 `PERMISSIONS_LOCKED`.

**Sender.** The header `X-Ccfleet-Sender: <host>[/<tmux session>]`, which is not verified. It becomes the project key when the host is this one and the session belongs to a project, else `host:<host>[/<session>]`, or `unknown:` without a valid header.

**Text.** Control and invisible characters are removed and whitespace is collapsed. The typed line is:

```
[ccfleet agent message <id>] This was sent by another Claude session, which identifies itself as "<sender>" (hop 1 of 2), not typed by the user. … The request, up to the end marker: <prompt> [end ccfleet agent message <id>]
```

**Limits.** 2 hops; in any hour 30 prompts per sender, 12 per project and 60 in all. A sender's hop is one more than the highest hop it received in the last 2 hours. They are worked out from `agent-messages.json` in the state directory (mode `0600`; ids, projects, senders, sizes and hashes of the last 7 days, at most 1000). If that file is unreadable, nothing is sent.

#### `POST /api/v1/projects/:project_name/messages`

Body `{ "prompt": "…" }`, at most 4000 characters after cleaning; `?root=` as usual. JSON content type required.

201: `{ "message_id": "<32 hex>", "project": "<key>", "sender", "hop": 1, "max_hops": 2, "sent_at": "…" }`

| Status | `code` |
|---|---|
| 400 | `INVALID_REQUEST`, `INVALID_PROMPT` (empty, too long, or containing the marker) |
| 403 | `AGENT_PROMPTS_OFF`, `HOP_LIMIT` |
| 404 | `PROJECT_NOT_FOUND`, `UNKNOWN_ROOT` |
| 409 | `NO_SESSION`, `SESSION_BUSY`, `SESSION_NEEDS_INPUT`, `SESSION_NOT_READY`, `INPUT_DRAFT`, `INPUT_NOT_READY` (no empty input box on screen) |
| 429 | `RATE_LIMITED` |
| 500 | `AGENT_MESSAGES_FILE_INVALID` and other state file errors |
| 502 | `DELIVERY_FAILED` (tmux failed; part of the text may be in the input box) |

Refusals type nothing and do not count against the limits.

#### `GET /api/v1/projects/:project_name/wait`

Query: `message_id` (optional), `timeout_seconds` (1 to 90, default 60; Cloudflare closes requests at 100). Looks every 2 seconds and stops when the client disconnects. At most 20 waits at once (429 `WAIT_LIMIT`).

200: `{ "outcome", "project", "message_id", "picked_up", "session_state", "detail", "waited_ms" }`

- `finished`: with a `message_id`, the transcript shows that message and the end of its turn. Without one, claude was seen working and then idle twice in a row.
- `needs_input`: a question is on screen; `detail` holds it.
- `ended`: no session, or claude has exited.
- `already_idle`: no `message_id`, and claude was idle at the first look.
- `timeout`: none of these yet. `picked_up` says whether the message has reached the transcript.

#### `GET /api/v1/messages/:message_id/reply`

Query: `max_chars` (1 to 20000, default 8000). 404 `MESSAGE_NOT_FOUND` for an unknown id.

200: `{ "message_id", "project", "session_state", "status", "reply", … }`

- `finished`: `reply` is the text of the turn's last message, without tool calls, tool output, thinking or subagents, and with control and invisible characters removed. Also `truncated`, `total_chars`, `interrupted`, `api_error` and `note`. If a background task the turn started reports back, claude's follow-up counts as part of the same turn, so a later read can return a newer answer.
- `not_finished`, `not_matched` (the message is not in the project's transcripts): `reply` is `null` and `message` explains.

**Audit log.** Lines with `audit: true`: `agent_prompt_sent`, `agent_prompt_refused`, `agent_prompt_failed`, `agent_schedule_released`, `agent_schedule_refused`, `agent_settings_refused`, `agent_reply_read`. They hold ids, sender, IP, size, SHA-256 and code, never text, and are written at any `LOG_LEVEL`.
### Event feed

What happened in each session: events reported by Claude Code hooks, and things ccfleet did itself.

An event:
```json
{ "id": 1780272000000, "at": "2026-06-01T00:00:00.000Z", "type": "needs_input", "source": "hook",
  "project": "work/api", "claude_session_id": "254e6d44-…", "reason": "permission" }
```

- `id` rises with every event. `project` is the project key. `claude_session_id` and `reason` may be `null`.
- `project_renamed` also has `previous_project`. Older events keep the old key.
- No event holds prompt text, replies, tool input, tool names or paths.

| `type` | `source` | Claude Code hook | `reason` |
|---|---|---|---|
| `session_started` | `hook` | `SessionStart` | `startup`, `resume`, `clear`, `compact`, `fork`, `other` |
| `turn_started` | `hook` | `UserPromptSubmit` | `null` |
| `needs_input` | `hook` | `PermissionRequest`; `Notification` for prompts that wait | `permission`, `question`, `plan_approval`, `elicitation`, `quota_reset` |
| `turn_finished` | `hook` | `Stop`, `StopFailure`, `Interrupt` | `completed`, `background_running` (background tasks are still going), `interrupted`, an API error type such as `rate_limit`, or `error` |
| `subagent_started`, `subagent_stopped` | `hook` | `SubagentStart`, `SubagentStop` | `null` |
| `session_ended` | `hook` | `SessionEnd` | `clear`, `resume`, `logout`, `prompt_input_exit`, `other` |
| `session_created` | `ccfleet` | | `user`, `autostart`, `schedule`, `rename` |
| `session_killed` | `ccfleet` | | `user`, `rename` |
| `session_restarted` | `ccfleet` | | `watchdog` |
| `session_reloaded` | `ccfleet` | | `user` |
| `schedule_run` | `ccfleet` | | the run's `result`, such as `sent` or `skipped_busy` |
| `project_renamed` | `ccfleet` | | `null` |
| `input_received` | `ccfleet` | | `null`. The session stopped waiting; its `claude_session_id` is set. Seen within about 5 seconds. |

One permission prompt can give two `needs_input` events: `PermissionRequest` fires at once, and `Notification` follows after about six seconds without an answer.

#### `GET /api/events`

Newest first. Query parameters, all optional: `project` (a key), `type` (one or more, comma-separated), `since` (ISO 8601 time with `Z` or an offset), `limit` (1 to 200, default 50) and `before` (the `next_cursor` of the previous page). Anything else gets 400 `INVALID_FILTER`.

**Response:** `{ "events": [ … ], "next_cursor": 1780272000000 }`. `next_cursor` is `null` on the last page.

#### `GET /api/events/stream`

Server-Sent Events, with the same `project` and `type` filters. Each message is `id: <event id>` and `data: <event as JSON>`. A comment is sent every 25 seconds to keep proxies from closing the connection. A client that reconnects with `Last-Event-ID` first gets the events it missed, up to 200; if there were more, an `event: gap` message comes before them, and the client should reload from `GET /api/events`. At most 20 streams are open at once; the next gets 503 `STREAM_LIMIT` with `Retry-After`. A client that stops reading is disconnected.

#### `POST /api/hooks/claude`

Where `bin/ccfleet-hook.js` posts. Not for other clients. It accepts requests only from this machine's loopback address with a loopback `Host` and no proxy headers, so a tunnel on the same host can't reach it (403 `NOT_LOCAL`), and only with the token from `hook-endpoint.json` in the state directory (401). Basic auth does not apply. Bodies are limited to 16 KB and 1200 requests a minute.

Body: `hook_event_name`, `session_id` and `cwd`, plus optional `pid`, `sent_at`, `source`, `reason`, `error`, `notification_type`, `tool_name` (`AskUserQuestion` or `ExitPlanMode` only) and `background`. Unknown fields are refused.

**Response:** 202 `{ "recorded": true }`, or `{ "recorded": false, "reason": "IGNORED" | "UNKNOWN_PROJECT" | "NOT_SAVED" }`. Errors: 400 `INVALID_EVENT`, 401 `UNAUTHORIZED`, 403 `NOT_LOCAL`, 413 `TOO_LARGE`, 415 `NOT_JSON`, 429 `RATE_LIMITED`, 503 `NOT_READY`.

`cwd` is mapped to a project by real path, since roots may be symlinks. Claude's working directory follows its `cd` commands, so a session stays with the project it was first seen in until it starts again.

#### Storage

`events.jsonl` in the state directory (mode `0600`), one event per line. Events are kept for 30 days and the file is kept under 5 MB; both limits can be [changed](ENV_VARS.md). Unreadable lines are skipped and counted in the log.

#### Installing the hook

```bash
node bin/ccfleet-install-hook.js --dry-run     # show what would change
node bin/ccfleet-install-hook.js               # add it to ~/.claude/settings.json
node bin/ccfleet-install-hook.js --uninstall   # remove it
```

`--settings <file>` picks another settings file. Add `--state-dir <dir>` if the ccfleet service sets `CCFLEET_STATE_DIR`. Other hooks and settings are kept, the old file is saved next to it as `settings.json.ccfleet-backup-<time>`, and running it again changes nothing. Run it again after moving the ccfleet checkout.

Hooks run in the background, so Claude doesn't wait for them; only `SessionEnd` is waited for, because Claude exits right after it. The script gives up after a second, prints nothing and always exits 0. If ccfleet is down, the event is lost and the pane is used. `Interrupt` needs Claude Code 2.1.335 or later. Under Docker the hook does not work, because a claude on the host does not reach the container over loopback; status then comes from the pane.

### Dashboard data

#### `GET /api/overview`

One light per session of a listed project, in name order. Projects that share a session name are left out.

```json
{
  "lights": [{
    "key": "work/api", "name": "api", "root": "work", "session_name": "work-api",
    "color": "yellow", "label": "PR Ready", "pull_request": { "number": 58, "url": "https://github.com/…/pull/58" },
    "detail": null, "since": "2026-06-01T09:00:00.000Z", "subagents": 0
  }],
  "counts": { "red": 0, "yellow": 1, "green": 0, "off": 0 },
  "at": "2026-06-01T10:00:00.000Z"
}
```

| `color` | When |
|---|---|
| `red` | The session needs input. `label` says what for. |
| `green` | Claude is working. `subagents` counts those that are running. |
| `yellow` | Idle, with an open pull request whose checks failed or have all finished; or Claude has exited; or the status can't be read. |
| `off` | Idle. |

Only the last three pull requests of the current conversation are looked at, through `gh`. Results are shared between clients for 2 seconds, or until the next event.

#### `GET /api/overview/today`

The day since midnight, server time: `from`, `to`, `projects` (each with `segments` of `working` and `waiting`, `working_ms`, `waiting_ms`, `longest_turn_ms`, `longest_wait_ms`, `turns_finished`, `most_subagents`), `waiting_ms`, `awards`, `schedules` (`ran`, `failed`, `skipped`), `tokens` (`project`, `output_tokens`, `partial`) and `ccfleet_started_at`.

- Segments come from the event feed, so they need the hook. A turn whose end was missed stops at the project's last event unless the session is still working.
- `tokens` covers running sessions, subagents included, and is refreshed every 5 minutes. `partial` means a transcript was too big to read whole, so the number is a minimum.
- Shared between clients for 30 seconds.

### Overnight summary

What each project did in the 14 hours before it was written. ccfleet works out the facts from the event history; Claude writes the text.

- Written at `CCFLEET_SUMMARY_CRON`, or on request. One that came due while ccfleet was down or the machine slept is still written within 6 hours. Only the latest is kept, in `summary.json` in the state directory (mode `0600`).
- Claude gets, per project, up to 6 turns: the prompt (300 characters) and Claude's last text in the turn (1200 characters), at most 120,000 characters in all and 30 projects. This text goes to Anthropic under the account the sessions use. It is not stored or logged by ccfleet.
- The call is `claude -p` in safe mode with no tools, hooks, MCP servers or saved conversation, a 3-minute limit and a spending limit of 1 USD. Its answer is checked against a schema, cut to length, and used only for projects that were in the input.
- If Claude fails, the summary has the facts and an `error_code`: `SUMMARY_TIMEOUT`, `SUMMARY_CLAUDE_MISSING`, `SUMMARY_CLAUDE_FAILED` or `SUMMARY_BAD_REPLY`.

#### `GET /api/summary`

```json
{
  "summary": {
    "version": 1, "from": "…", "to": "…", "headline": "…", "error_code": null,
    "projects": [{ "project": "client-1/api", "did": "…", "needs": null, "working_ms": 5039090, "waiting_ms": 0, "turns_finished": 3, "errors": 0, "schedules_failed": 0 }]
  },
  "writing": false,
  "next_run_at": "…"
}
```

`summary` is `null` until the first one. `headline`, `did` and `needs` are `null` without Claude's text; they are untrusted, so show them as text. `next_run_at` is `null` without a schedule.

#### `POST /api/summary`

Starts one now and returns 202 with the same body, `writing: true`. Needs `Content-Type: application/json`. While one is being written the request joins it. 429 `SUMMARY_TOO_SOON` within a minute of the last.

### Phone alerts

Off unless `CCFLEET_ALERT_PROVIDER` is set; needs the hook. An alert is sent when a session in tmux needs input, and, if `CCFLEET_ALERT_LONG_TURN_MINUTES` is set, when a turn of at least that length finishes without being interrupted.

- `ntfy`: a POST to the topic URL with the text `A Claude Code session needs input`.
- `webhook`: a POST with `{ "event": "needs_input" | "turn_finished", "message": "…", "at": "…" }`.

With `CCFLEET_ALERT_INCLUDE_PROJECT=true` the message names the project key, and the webhook adds `project`. Prompt and reply text is never sent.

ccfleet waits 10 seconds and checks the session again, so a prompt answered at once sends nothing. A project gets at most one alert a minute (a second one waits) and all projects together at most 30 an hour (further ones are dropped and logged). Each request times out after 5 seconds; timeouts, connection errors, 429 and 5xx are retried after 2 and 8 seconds. Redirects are not followed. The log records the outcome without the URL or token.

### `GET /api/peers`

Sessions on other ccfleet hosts, fetched by this server so the browser never holds the peers' credentials. Configured in `.env`:

```
CCFLEET_PEERS=studio=https://studio.example.com,linux=http://100.64.0.7:3001
CCFLEET_PEER_HEADERS={"studio":{"CF-Access-Client-Id":"…","CF-Access-Client-Secret":"…"}}
```

Keys are lowercase, up to 24 characters. Headers are validated like the MCP bridge's. **Reload Config** picks up changes; an invalid value is rejected and nothing changes.

**Response:** `{ "peers": [{ "key", "url", "ok", "error": null|TIMEOUT|UNREACHABLE|AUTH|AUTH_REDIRECT|HTTP_ERROR|BAD_RESPONSE|TOO_LARGE, "sessions": [{ session_name, project_name, root, started_at, last_activity_at, activity: { state, detail }, managed }], "checked_at" }], "config_error": null }`

Each peer is asked for its `/api/sessions` with a 5-second timeout. Results are cached for 4 seconds, and concurrent requests share one fetch. Peer data is validated, and strings are cleaned and length-capped. A peer that changes between reachable and unreachable is logged once per change.

`GET /api/sessions` also returns `other_sessions`: tmux sessions running `claude` that don't belong to any project (started by hand), with the same `activity` field. On a host that runs one hand-started Remote Control session, install ccfleet with `GIT_ROOT` pointing anywhere and that session shows up here and on any dashboard that lists the host as a peer. `GET /api/config` adds `peers`, the number of configured peers.

### `GET /healthz`

Liveness probe. Returns `200 {"status":"ok"}` whenever the process is up. No auth required.

### `GET /readyz`

Readiness probe. Returns `200 {"status":"ok"}` when the server can shell out to `tmux` successfully, `503 {"status":"fail","reason":"<short>"}` otherwise. No auth required.

### `GET /health`

Deep health check. Synthetically probes each dependency:

- `tmux` — runs `tmux -V` with a 1s timeout
- `git_root` — stats `GIT_ROOT` and checks it is a readable directory
- `claude` — checks the `claude` binary is on `PATH` (`which claude`) with a 1s timeout
- `git_root` — every root is probed. `ok` when all are readable, `degraded` when some are, `fail` when none are. `checks.git_root.roots` maps each root key to `ok` or `fail`; paths are not reported.

**Response:**
```json
{
  "status": "ok",
  "checks": {
    "claude":   { "status": "ok",   "latency_ms": 12 },
    "git_root": { "status": "ok",   "latency_ms": 1  },
    "tmux":     { "status": "ok",   "latency_ms": 8  }
  },
  "checked_at": "2026-05-29T12:00:00Z"
}
```

Overall `status` is `ok` only if every dependency is `ok`; otherwise `degraded` (HTTP 200) if `claude` fails or only some roots are readable, `fail` (HTTP 503) if `tmux` fails or no root is readable. No secrets, paths, or hostnames leak beyond what is already in the spec. No auth required for v1 (private VPN); revisit if the surface ever widens.

### `GET /api/status/:session_name`

Returns the current pane command for a session — used for live status polling.

**Response:**
```json
{ "session_name": "bookmarkminder", "current_command": "claude", "status": "active" }
```

Frontend polls this every 5 seconds for visible sessions.

## Frontend Specification

Single-page app. Three sections, top to bottom:

### Header
- App name on the left
- Logged-in user indicator on the right (from basic auth)
- A small "refresh" button that re-fetches projects + sessions

### Active Sessions
- One row per running session, from `activity` in `GET /api/sessions`. Status filters (All, Needs input, Working, Idle) above the list show a count each; Idle also holds sessions that exited or can't be read.
- With two or more roots, rows are grouped by root in collapsible sections. A section header shows the root chip, session counts and a **needs input** count; collapsed sections are remembered per browser in `localStorage`. With one root the rows are a flat list.
- Within a group, sessions that need input come first, then working, then idle, then by name. A banner counts the sessions waiting on the user.
- Each row shows: status dot and badge (the badge carries the text, so color is never the only signal), project name, badges (autostart failed, prompts off, boot, name clash) and a line saying what claude is doing: the question for needs input, the spinner line for working, or when it last replied and how long it has been idle.
- **Open** deep-links to `https://claude.ai/code` (Remote Control surface) in a new tab. The ⋯ menu holds:
  - **Attach Terminal** — opens ttyd in a new tab attached to this session (only when `TTYD_URL` is set)
  - **Edit .env** and **Settings** — see Start a Session
  - **Start at Boot** checkbox — see Start a Session
  - **Kill Session** — opens a confirm dialog, then `DELETE`s the session
- The menu opens with focus on its first item, arrow keys move between items, and Escape or a click outside closes it. The 5-second refresh waits while a menu is open.
- If no sessions are running, show a friendly empty state.

### Other Machines
- Shown when `CCFLEET_PEERS` is set. One group per peer, with its session count or the reason it can't be read, a **needs input** count, and a **Dashboard** link to that host's ccfleet.
- Rows are read-only, with status, name, what claude is doing, and **Open** (Remote Control).
- Active sessions also lists **Other Claude sessions in tmux** for hand-started sessions on this host.

### Tasks to Fix
- **Tasks Without a Project** and **Task Files With Problems**, on the Projects page, each shown only when there are some. Renaming a project that has tasks warns that they still report under the old name.

### Start a Session
- A search box filters projects without a session across the roots in view (up to 50 results, each with its root chip).
- With an empty search and two or more roots, one card per root shows its project and running counts; selecting a card lists that root's projects without a session, with the root folder, its defaults and a **Root Settings** button. With one root, the projects are listed directly.
- Each row shows: project name, badges, **Start Session** and a ⋯ menu with **Edit .env**, **Settings**, **Rename** and **Start at Boot**. Active sessions and the detail page have **Rename** too; with a session running it is stopped and started again. The Rename dialog takes the new name and **Use the new name in Claude**, then opens the renamed project's page.
- Tapping "Start session" calls `POST /api/sessions`, then moves the project to the Active Sessions section
- The **Start at Boot** checkbox in every ⋯ menu calls `PUT /api/projects/:name/autostart`. If the server rejects the change, the checkbox reverts and an error toast appears.
- If the last startup run gave up on a project, its name shows an **autostart failed** badge; the tooltip gives the attempt count and error code.
- **Settings** in every ⋯ menu opens a dialog with Model (text, blank = default), Name in Claude (the Remote Control name's project part, blank = git origin or folder name), Effort, Permission prompts (Default / On / Off) and **Restart the session if it stops**. Each Default option names the global value. Choosing Off, or inheriting a global Off, shows a warning. Save calls `PUT /api/projects/:name/settings`; for a running session **Save & Reload** also calls the reload endpoint. Server errors show inside the dialog.
- The menu item reads **Settings •** when the project has overrides. An outlined **prompts off** badge marks every project whose sessions will get `--dangerously-skip-permissions`.
- **New Repo** and **Clone Repo** buttons sit beside the section heading. Each opens a dialog; the browser checks the name and URL format before sending, and server errors (including the "already exists" message) show inside the dialog.
- With two or more roots: a switcher above Active sessions (All plus one pill per root with its project count, remembered per browser in `localStorage`) filters both sections. New repo and Clone repo show a root picker that starts on the filtered root. With one root none of this appears.
- **Root Settings** edits the display name and root defaults; the folder is shown read-only. Project Settings Default labels name their source, e.g. "Default (high, from Client 1)".
- Projects with `session_conflict` show a **name clash** badge and a disabled Start session button.
- Running clones appear at the top of the list with a **cloning…** badge and their URL. Failed clones show **clone failed** and git's error until the job expires. A toast reports when a clone started from this page finishes or fails.

### Project Detail
- Project names in both sections link to `#/p/<root>/<name>`, which replaces the lists with the project's detail page; **← All projects** or the browser's Back returns. The page polls `GET /api/projects/:name/detail` with the rest of the dashboard every 5 seconds, and nothing polls while the tab is hidden.
- Header: root chip, name, status badge and the usual badges; the conversation title; a line with what claude is doing, model, effort, permission mode, branch and session uptime. Buttons: **Open**, **Attach Terminal**, **Settings**, **Edit .env**, **Kill Session**, or **Start Session** when none is running.
- A banner with the pending question when the session needs input.
- Tiles: tokens in this conversation (input including cache, output, cache reads), plan usage (only when Claude's status line shows it, labelled as account-wide), CPU, memory and disk.
- **Terminal:** the last 30 lines of the session's pane, collapsible.
- **Pull requests:** each PR the conversation opened, with its state and check counts, or a note when `gh` is missing or failed.
- Activity: the timeline with All, Tools, Agents and Errors filters and a count on each.
- Agents: one row per subagent with type, status, task, tool calls, tokens and age; selecting a row shows its last six steps.
- **Scheduled Tasks:** jobs run by launchd, cron or systemd, with status, schedule, next run and last result. Read-only, and hidden when there are none. A project with a failed or missed task has a badge in the lists too.
- **Scheduled prompts:** each schedule's cron, next run, prompt and last result, with Run now, Edit, Pause or Resume, and Delete. **Add** opens a dialog with the cron expression (with examples), the prompt, **Start the session first if it isn't running** and **Enabled**.
- Files changed and Conversations (the one `--continue` opens is marked).
- Rebuilding the page on each poll keeps keyboard focus on the same control. Two columns above 820px, one below.

### Mobile Layout
- Single column always — no responsive tricks needed
- Buttons big enough to tap (min 44px tall, per iOS HIG)
- No hover-only interactions

## Security

This is going on a private network behind a VPN, but defense in depth:

1. **Bind to a single interface** if possible (`0.0.0.0` is fine on the VPN-only network; `127.0.0.1` only if you'll tunnel separately).
2. **Basic auth** on every endpoint, including static files. Credentials in env vars, not committed.
3. **Sanitize project names hard.** Allow only `[a-zA-Z0-9._-]`. Reject anything else. Lookup against the actual directory listing — never trust the request value to be a real project.
4. **Use `execFile`, not `exec`.** No string concatenation into shell commands.
5. **HTTPS optional but nice** — self-signed cert is fine for personal use. Skip for v1 if it's a hassle.
6. **No write access to project files** through this tool. Git operations belong in Claude Code itself or a real IDE.

## Configuration

Single `.env` file at the repo root:

```
PORT=3001
GIT_ROOT=/Users/doug/git
BASIC_AUTH_USER=doug
BASIC_AUTH_PASS=<long-random-string>
TTYD_URL=http://mini.local:7681
REMOTE_CONTROL_URL=https://claude.ai/code
```

Defaults sensibly when env vars are missing, except for `BASIC_AUTH_PASS` which should refuse to start if unset.

## Repository Layout

```
ccfleet/
├── README.md
├── SPEC.md              ← this file
├── package.json
├── server.js            ← Express app, all routes
├── lib/
│   ├── projects.js      ← scan ~/git for repos
│   ├── tmux.js          ← wrappers for tmux ls / new / kill
│   ├── autostart.js     ← Start at boot list and startup run
│   ├── projectSettings.js ← per-project claude overrides
│   ├── repos.js         ← create empty repos, background git clone
│   ├── roots.js         ← GIT_ROOT / CCFLEET_ROOTS parsing, project identity
│   ├── rootSettings.js  ← root display names and defaults
│   ├── stateDir.js      ← state directory and atomic JSON writes
│   ├── promptDelivery.js ← types a prompt into an idle session (schedules and agents)
│   ├── projectStatus.js ← what a session is doing, for code that acts on it
│   ├── agentMessaging.js ← prompts between agents: rules, marking, wait, read
│   ├── agentMessages.js ← record of those prompts, hop and rate limits
│   ├── agentRoutes.js   ← their /api/v1 routes
│   ├── agentSender.js   ← who a request says it is from
│   ├── agentTurn.js     ← follows one prompt through Claude's transcript
│   ├── eventFeed.js     ← event routes; ties together the modules below
│   ├── eventSchema.js   ← event types, reason codes, hook payload schema
│   ├── eventStore.js    ← events.jsonl history
│   ├── eventStream.js   ← Server-Sent Events
│   ├── waitWatcher.js   ← notices when a question was answered
│   ├── tasks.js         ← reads what jobs outside ccfleet report
│   ├── summary.js       ← overnight summary: facts, schedule, storage
│   ├── summaryWriter.js ← the Claude call that writes its text
│   ├── recentTurns.js   ← prompts and answers since a given time
│   ├── overview.js      ← data for the dashboard and light board
│   ├── lights.js        ← session status to stoplight
│   ├── dayTimeline.js   ← events to working and waiting times
│   ├── sessionStatus.js ← hook-reported status, combined with the pane
│   ├── projectLocator.js ← working directory to project
│   ├── hookEndpoint.js  ← port and token file for the hook script
│   ├── hookInstaller.js ← edits Claude Code settings files
│   ├── alerts.js        ← ntfy and webhook alerts
│   └── auth.js          ← basic auth middleware
├── public/
│   ├── index.html
│   ├── app.js           ← Projects list, project page, dialogs
│   ├── dashboard.js     ← Dashboard and light board
│   ├── dashboard.css
│   ├── theme.js
│   └── style.css
├── ecosystem.config.js  ← PM2 config (retained for fallback; launchd is primary)
├── launchd/             ← macOS LaunchDaemon plists
│   ├── com.ccfleet.plist
│   └── com.ccfleet.ttyd.plist
├── scripts/
│   └── install-launchd.sh
├── .env.example
└── .gitignore
```

## Build Plan

A suggested order for Claude Code to work through. Each step should leave the app in a working state.

### Step 1: Scaffolding
- `npm init -y`, install `express`, `express-basic-auth`, `dotenv`
- Create the directory layout above
- `.gitignore` for `node_modules/`, `.env`, logs
- Basic `server.js` that listens on `PORT` and serves a "hello" route

### Step 2: Project discovery
- Implement `lib/projects.js` — read `GIT_ROOT`, filter to directories with `.git`
- Wire up `GET /api/projects`
- Hand-test with curl

### Step 3: Session listing
- Implement `lib/tmux.js` — `listSessions()` using `tmux ls -F "#{session_name}|#{session_created}|#{pane_current_command}"`
- Handle the "no sessions" case where tmux returns non-zero
- Wire up `GET /api/sessions` and `GET /api/status/:name`

### Step 4: Session lifecycle
- Implement `createSession(projectName)` and `killSession(sessionName)` in `lib/tmux.js`
- Sanitize names; verify project exists before creating; verify session exists before killing
- Wire up `POST /api/sessions` and `DELETE /api/sessions/:name`

### Step 5: Auth
- Add `express-basic-auth` middleware before all routes
- Refuse to start if `BASIC_AUTH_PASS` is missing or empty

### Step 6: Frontend
- `index.html` with the three sections from the Frontend Specification
- `app.js` polls `/api/sessions` every 5 seconds
- Vanilla fetch, no build step, no frameworks

### Step 7: Deep links
- "Open" button   `REMOTE_CONTROL_URL` in `target="_blank"`
- "Attach (terminal)" button   `TTYD_URL` in `target="_blank"`
- Document the ttyd command to run alongside this server:
  ```
  ttyd -p 7681 -W -c $BASIC_AUTH_USER:$BASIC_AUTH_PASS tmux a
  ```

### Step 8: Service supervision
- launchd LaunchDaemon plists in `launchd/` with `KeepAlive: true` and `RunAtLoad: true`
- Install script at `scripts/install-launchd.sh` — copies plists to `/Library/LaunchDaemons/`, sets ownership, bootstraps via `launchctl bootstrap system`
- README section on `sudo bash scripts/install-launchd.sh`

### Step 9: Polish
- Loading states on buttons (disable + spinner while requests are in flight)
- Toast/notification on errors instead of `alert()`
- Confirm dialog for kill that requires typing the project name (or just a checkmark — your call)
- "Last refreshed" timestamp in the header

## Testing Approach

Manual is fine for v1. Real test cases to walk through after each step:

1. Start the server with no tmux sessions running   projects list should populate, sessions list should be empty.
2. Start a session via the UI   it should appear in the Active Sessions section within 5 seconds.
3. Kill the session via the UI   it should disappear and reappear under Start a Session.
4. Start a session, then `exit` Claude in the actual tmux session   status should flip from `active` to `idle`.
5. Try to start a session with a name containing `;` or `..` via curl   should be rejected.
6. Restart the Mini   after boot, the server should come up automatically via launchd.

## Open Questions

These need a decision before or during implementation:

1. **Stale session cleanup.** If a session goes `idle`, do we auto-kill after N minutes, or just show the status and let the user decide? **Suggested:** show only, user decides. Auto-kill is a footgun.
2. **Multiple sessions per project.** Useful for git worktrees or parallel feature branches. **Suggested:** v1 supports one session per project. Add suffix support (`bookmarkminder-feat-x`) in v2 if needed.
3. **Session naming on creation.** Always use the project directory name, or let the user provide a custom name? **Suggested:** v1 uses directory name. Custom names are v2.
4. **ttyd auth sharing.** Should ttyd use the same basic auth credentials as the dashboard? **Suggested:** yes, simplest is one env var pair for both.
5. **HTTPS.** Self-signed cert via mkcert, or HTTP only behind VPN? **Suggested:** HTTP for v1, document the upgrade path.

## Future Ideas (Not v1)

- **Project tags or pinning** — favorite a project so it's always at the top
- **Session history** — when was the last time you worked on `propagate-iac`?
- **Git status badge** per project — dirty/clean, current branch
- **Webhook on session events** — fire a Home Assistant notification when a session goes idle, since you've already got the HA infrastructure
- **Quick-prompt** — send a one-shot prompt to a fresh `claude -p` invocation. Watch the ToS line carefully if you build this; keep it human-paced and visible.
- **Multiple machines** — if you ever add a second always-on host, this becomes a "fleet of fleets" problem. Don't design for it until it exists.

## Style and Conventions

A few things that will keep Claude Code on-brand when working in this repo:

- Surgical edits over broad rewrites. When fixing a bug, change the minimum needed.
- Sort object keys, IAM-style policy fields, and alphabetizable arrays alphabetically where there's no semantic order.
- Comments explain *why*, not *what*. The code already shows *what*.
- No TypeScript for v1. No build step. The whole point is "I can SSH in and edit a file."
- Use `async/await`, not callbacks or raw promises. No `.then()` chains.
- Error responses are JSON: `{ "error": "human-readable message" }`. Never HTML error pages from Express defaults.

## License

MIT or whatever Doug prefers for his own projects. Add a LICENSE file before going public (if it ever goes public).

## How To Hand This To Claude Code

After cloning this repo with just `SPEC.md` and `README.md` (stub) in it:

```
cd ~/git/ccfleet
claude
```

Then:

> Read SPEC.md. We're building this together. Start with Step 1 from the Build Plan and stop after each step so I can review before you move on. Don't skip ahead. Confirm you've read the Compliance Notes section before writing any code.

