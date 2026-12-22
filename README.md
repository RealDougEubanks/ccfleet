<!--
doc: README
last-refreshed: 2026-06-01
generated-by: doc-refresh skill
-->

# ccfleet

**A web dashboard for centrally managing Claude Code remote-control sessions. Start and stop Claude Code processes from a browser, then connect to them from the Claude Code desktop, mobile, or web app.**

> **SECURITY:** ccfleet has no built-in authentication. Access control is provided by Cloudflare Access (JumpCloud SAML) when accessed remotely, and by network trust on the local LAN. Never expose port `3001` directly to the public internet. See [`SECURITY.md`](SECURITY.md).

## The dashboard

The start page shows a stoplight for every running session: **red** is stopped until you answer, **yellow** is worth a look (a pull request is ready or failing), **green** is working, dark is idle. Below it are the sessions that need you, recent changes and a timeline of the day. **Light Board** shows the lights alone, with a wall mode for a spare screen. **Projects** is where you start, stop and set up sessions.

The timeline and recent changes need the Claude Code hook: run `node bin/ccfleet-install-hook.js`.

## Quick Start

> **Prerequisites:** Node.js 20+, `tmux`, `claude` CLI, and a populated `~/git/` directory of repositories.

**Option A — Docker (Linux only)**

> Docker requires a Linux host. On macOS the container runs inside a VM that
> cannot reach the host tmux server or the host `claude` binary, so sessions
> will not work. Use Option B or C on macOS.

```bash
git clone <repo-url>
cd ccfleet
cp .env.example .env   # fill in GIT_ROOT at minimum
docker compose up -d
```

**Option B — Node directly (foreground)**

```bash
git clone <repo-url>
cd ccfleet
npm ci --omit=dev
cp .env.example .env   # fill in GIT_ROOT at minimum
npm test               # 237/237 should pass
npm start
```

Open `http://<host>:3001`.

**Option C — Boot-time service (macOS or Linux)**

This is the recommended path for a machine you SSH into. The service starts before any user logs in and restarts automatically if it crashes.

*macOS (launchd):*
```bash
git clone <repo-url>
cd ccfleet
cp .env.example .env   # fill in GIT_ROOT at minimum
sudo bash scripts/install-launchd.sh
```

The script installs both ccfleet and ttyd as LaunchDaemons under
`/Library/LaunchDaemons/`. Dependencies (`node_modules`) are installed
automatically if missing. Logs land in `~/Library/Logs/ccfleet/`.

```bash
# Verify it started
curl http://localhost:3001/readyz          # {"status":"ok"}
launchctl list | grep ccfleet             # both services listed

# Uninstall
sudo bash scripts/install-launchd.sh uninstall
```

*Linux (systemd):*
```bash
git clone <repo-url>
cd ccfleet
npm ci --omit=dev
cp .env.example .env   # fill in GIT_ROOT at minimum
sudo bash scripts/install-systemd.sh
```

Open `http://<host>:3001`.

## What This Does

ccfleet lets you manage Claude Code sessions from any browser. It scans a directory of git repositories, shows which ones have an active `claude` process, and lets you start or stop a session with one tap. Once a session is running, open it directly in the Claude Code desktop, mobile, or web app using the Remote Control feature — the actual conversation happens there. ccfleet only handles the lifecycle of the underlying tmux sessions; it does not wrap Claude Code, proxy its traffic, or store any credentials.

## Architecture in 30 Seconds

```mermaid
graph LR
  Phone[Phone / Laptop browser] -- Cloudflare Access --> Tunnel[cloudflared tunnel]
  Tunnel --> Express[Express :3001]
  Express -- execFile --> Tmux[tmux sessions]
  Express -- execFile --> Git[git remote]
  Tmux -- runs --> Claude[claude CLI]
  Phone -. deep link .-> RemoteControl[claude.ai/code]
  Phone -. optional .-> Ttyd[ttyd :7681]
  Ttyd --> Tmux
```

## Key Files

| Path | Purpose |
|------|---------|
| `server.js` | Express app, all HTTP routes |
| `lib/projects.js` | Scans each root for git repositories and flags tmux session-name clashes |
| `lib/roots.js` | Parses `GIT_ROOT` and `CCFLEET_ROOTS` and resolves a (root, project) pair to a folder and session name |
| `lib/rootSettings.js` | Stores root display names and root-level claude defaults |
| `lib/tmux.js` | Wraps `tmux list-sessions`, `new-session`, `kill-session`, `respawn-pane` |
| `lib/git.js` | Extracts the project name from `git remote get-url origin` |
| `lib/claude.js` | Builds the `claude` launch command and checks for prior session history |
| `lib/autostart.js` | Stores the Start at boot list and starts those sessions when ccfleet starts |
| `lib/projectSettings.js` | Stores per-project model, effort, and permission-prompt overrides |
| `lib/repos.js` | Creates empty repos and runs `git clone` jobs, never over an existing folder |
| `lib/stateDir.js` | Locates ccfleet's state directory and writes its JSON files atomically |
| `lib/health.js` | Synthetic probes for `tmux`, `claude`, and every root |
| `lib/sanitize.js` | Strict input validators (project names, session names) |
| `public/` | Static frontend (vanilla JS, no build step) |
| `launchd/` | macOS LaunchDaemon plists for boot-time startup |
| `scripts/install-launchd.sh` | Install/uninstall launchd services (macOS) |
| `scripts/install-systemd.sh` | Install/uninstall systemd services (Linux) |
| `docs/spec.md` | Full specification |
| `docs/assumptions.md` | Recorded non-obvious decisions |

## Commands

| Command | What it does |
|---------|--------------|
| `npm ci --omit=dev` | Install production dependencies (use `npm ci` for dev/test) |
| `npm test` | Run the unit test suite (237 tests) |
| `npm run lint` | Run ESLint across all source files |
| `npm start` | Start the Express server |
| `docker compose up -d` | Run in Docker — **Linux hosts only** (see `Dockerfile`, `docker-compose.yml`) |
| `sudo bash scripts/install-launchd.sh` | Install as boot-time launchd services (macOS) |
| `sudo bash scripts/install-systemd.sh` | Install as boot-time systemd services (Linux) |

## Git Hooks

After cloning, run the one-time hook installer:

```bash
scripts/install-hooks.sh
```

This points git at the version-controlled hooks in `.githooks/` via `core.hooksPath`. The hooks are optional — ccfleet runs fine without them — but they catch real problems before they reach CI or production.

| Hook | When it runs | What it checks |
|------|-------------|---------------|
| `pre-commit` | Every `git commit` | Staged secrets and `.env` files; merge conflict markers; files over 1 MB; `console.log` in production code; `// TODO` comments; `.only()` in test files (which would skip the rest of the suite in CI); `package.json`/lockfile out of sync; shellcheck on shell scripts; ESLint on staged JS; full test suite |
| `pre-push` | Every `git push` | Blocks direct pushes to `main`; full lint and test suite |

**Why bother if CI already catches this?** The hooks give you the feedback in ~3 seconds at commit time instead of 2–3 minutes after a push. Secrets in particular are the one failure mode worth catching before they leave your machine — rotating a committed credential that hit a remote is painful even if you catch it immediately.

**Bypassing:** `git commit --no-verify` skips the pre-commit hook for a single commit. CI on the pull request remains the enforcement boundary and cannot be bypassed.

**Uninstalling:** `git config --unset core.hooksPath`

## Environment Variables

See [`docs/ENV_VARS.md`](docs/ENV_VARS.md) for the full reference.

| Variable | Required | Description |
|----------|----------|-------------|
| `PORT` | no | HTTP port (default `3001`) |
| `GIT_ROOT` | this or `CCFLEET_ROOTS` | Directory containing project subdirectories (the default root) |
| `CCFLEET_ROOTS` | this or `GIT_ROOT` | More project folders as `key=path` pairs, e.g. `client-1=~/clients/one,side=~/side`. See [Project roots](#project-roots) |
| `RATE_LIMIT_PER_MINUTE` | no | API requests per client IP per minute (default `600`) |
| `CLAUDE_MODEL` | no | Model passed to `--model` (default `claude-sonnet-4-6`) |
| `CLAUDE_EFFORT` | no | Effort level: `low`, `medium`, `high`, or `highest` (default `medium`) |
| `CLAUDE_SKIP_PERMISSIONS` | no | Set to `true` to pass `--dangerously-skip-permissions` — **disables all file permission checks**. Default `false`. See warning below. |
| `REMOTE_CONTROL_PREFIX` | no | Prefix for `--remote-control` identifiers (default: machine hostname via `os.hostname()`) |
| `TTYD_URL` | no | URL of optional `ttyd` terminal |
| `REMOTE_CONTROL_URL` | no | Override for the Open button (default `https://claude.ai/code`) |
| `LOG_LEVEL` | no | `pino` log level (default `info`) |
| `LOG_FILE` | no | Write the log to this file and rotate it by size (`LOG_MAX_SIZE_MB`, default 10; `LOG_MAX_FILES`, default 5). Set by the launchd and systemd installers |
| `CCFLEET_STATE_DIR` | no | Absolute path for ccfleet's own state (the autostart list, per-project settings, and root names and defaults). Defaults to `~/Library/Application Support/ccfleet` on macOS, `~/.local/state/ccfleet` elsewhere |

## Start sessions at boot

Tick **Start at Boot** in any project's ⋯ menu. Whenever ccfleet starts, it starts a session for every ticked project that isn't already running. With the Option C service installed, that includes every boot, before anyone logs in. Use it for projects with scheduled tasks that need a live session.

- Projects start one at a time. A failed start (tmux or the network not ready yet, say) is retried for about two minutes before ccfleet gives up on that project and moves on. A project it gave up on shows an **autostart failed** badge; the ccfleet log has the details (`autostart_failed` events).
- This also runs when ccfleet restarts, including the dashboard's Restart button. A session you killed by hand comes back after a restart if its box is still ticked.
- ccfleet does not watch sessions after startup. If a session dies later, it stays down until you start it or ccfleet restarts.
- The list lives outside the repo, in `~/Library/Application Support/ccfleet/autostart.json` on macOS or `~/.local/state/ccfleet/autostart.json` on Linux. Set `CCFLEET_STATE_DIR` to move it. If you edit it by hand, restart ccfleet to pick up the change.
- Under Docker the state directory is inside the container. Mount a volume and point `CCFLEET_STATE_DIR` at it, or the list is lost when the container is recreated.

## Claude login

Sessions need a claude.ai subscription login. It is the only login type that supports Remote Control and your claude.ai MCP connectors. Log in once as the user ccfleet runs as:

```bash
claude            # then /login, and choose your Claude subscription
curl -s http://localhost:3001/health   # claude_auth should be {"status":"ok","method":"claude.ai"}
```

On an SSH-only machine the CLI stores this login in `~/.claude/.credentials.json` (mode `600`). The boot-time service can read that file before anyone logs in at the desktop, so sessions authenticate at boot. If your login ended up in the macOS Keychain instead (`security find-generic-password -s "Claude Code-credentials"` finds it), the service may not be able to read it after a reboot. `/health` will show `claude_auth: fail` if so.

**Do not set `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in ccfleet's `.env`.** A token from `claude setup-token` or an API key overrides the subscription login and only covers model calls. Sessions still start, but Remote Control never comes up and the claude.ai MCP connectors disappear. `/health` reports this as `claude_auth: degraded` with the method it found.

`/health` checks that a login is present and readable. It can't tell whether a login has expired; if sessions stop authenticating, repeat the `/login` step above.

## Project roots

A root is a folder of repos that the dashboard shows as its own group, for example one per client, or home, office and side projects. The names are yours; ccfleet treats them all the same.

```bash
GIT_ROOT=~/git
CCFLEET_ROOTS=client-1=~/clients/one,client-2=~/clients/two,side=~/side
```

- `GIT_ROOT` is the root with key `default`. Its projects keep the session names, autostart entries and settings they had before roots existed, so adding `CCFLEET_ROOTS` to an existing install changes nothing for them. You can also use `CCFLEET_ROOTS` alone.
- With two or more roots, the dashboard shows a switcher (All plus one button per root, remembered per browser), groups sessions under each root in collapsible sections, and shows one card per root under Start a session. With one root it looks as it always has.
- Keys are lowercase letters, digits and dashes, up to 24 characters. Sessions in a non-default root are named `<key>-<project>`, so `api` can exist under two clients. Pick keys you will keep: autostart and settings are stored under the key, and renaming it in `.env` orphans them.
- **Root Settings** on each group sets a display name ("Client 1", "Side projects") and root-level Model, Effort and Permission prompts. Settings layer `.env` → root → project, and every Default label says which layer it comes from. Display names and root defaults live in `roots.json` in the state directory; paths stay in `.env` because they decide where ccfleet may create and clone repos.
- New repo and Clone repo ask which root to use, starting on the one the switcher shows.
- A root can sit inside another, for example `CCFLEET_ROOTS=clients=~/git/clients` alongside `GIT_ROOT=~/git`; the outer root then leaves that folder out of its list. Two roots cannot point at the same folder, and there can be at most 20. A root that is missing or unreadable (an unplugged drive, say) shows an error in its group without hiding the others.
- If two projects map to the same tmux session name, for example `work-api` in the default root and `api` in root `work`, both show **name clash** and neither can start until you rename one folder.
- Roots organize projects; they don't isolate them. Every root shares one OS user, one Claude login and one set of git credentials. For a hard split, such as a separate Claude organization for work, run a second ccfleet under a different user account.
- Under Docker, mount each root into the container and use the container paths in `CCFLEET_ROOTS`.

## Per-project settings

Every project's ⋯ menu has **Settings**. It overrides `CLAUDE_MODEL`, `CLAUDE_EFFORT`, and `CLAUDE_SKIP_PERMISSIONS` for that project only. Leave a field on **Default** to inherit from the project's root, or from `.env` when the root sets nothing. Changes apply the next time the session starts; on a running session, **Save & Reload** restarts claude in place with `--continue`.

- A project that has any override shows **Settings •**. A project whose sessions will run without permission prompts, from an override or from the global setting, shows a red **prompts off** badge.
- Overrides are stored in `project-settings.json` in the same state directory as the autostart list, not inside the repo. A repo you clone therefore cannot switch off permission prompts for itself.
- Creating or cloning a repo clears any autostart entry or overrides left behind by an earlier repo with the same folder name.

## Create or clone a repo

**New Repo** (next to Start a session) creates `<root>/<name>` in the root you pick and runs `git init` in it. No remote is added and nothing is committed.

**Clone Repo** runs `git clone` into the root you pick. The folder name comes from the URL unless you type one.

- ccfleet never writes into a folder that already exists. If the name is taken, the clone is refused with a 409 and nothing on disk changes. Either remove the old folder yourself, or clone by hand into a different folder name. ccfleet does not offer either from the dashboard on purpose.
- Only `https://`, `ssh://`, and `git@host:owner/repo` URLs are accepted. `http://`, `file://`, local paths, and git's `ext::` transport are refused, and so are HTTPS URLs with a user name or token in them, because git would save it in `.git/config`.
- git runs with no terminal, so it cannot ask for a password. For a private HTTPS repo, set up a credential helper for the account ccfleet runs as (`gh auth setup-git`, or the macOS keychain helper). For SSH, the key must load without a passphrase prompt and the host must already be in `known_hosts` (`ssh -T git@github.com` once, by hand).
- Clones run in the background, up to three at a time, with a 30-minute limit each. The project shows **cloning…** until git finishes. If git fails, the partial folder is removed and the row shows **clone failed** with git's error for 15 minutes.

## Scheduled prompts

Each project's detail page (select its name) has a **Scheduled prompts** panel. A schedule is a cron expression and a prompt. When it comes due, ccfleet types the prompt into the running session, or skips the run if claude is busy, waiting for you, or you have typed something you haven't sent. A schedule can instead wait up to two hours for the session to be free, and can start the session first. Schedules are kept in `schedules.json` in the state directory.

## Scheduled tasks

Jobs that launchd, cron or systemd run for a project can show on its page too. The job writes a small JSON file when it starts and ends, and ccfleet shows its schedule, its last result and whether a run was missed. Failed and missed tasks are also named on the dashboard. ccfleet only reads these files. The format is in [docs/scheduledTasksSpec.md](docs/scheduledTasksSpec.md).

ccfleet runs on the same machine as the jobs, so it cannot tell you that the machine is down. Use an outside monitor for that.

## Overnight summary

Set `CCFLEET_SUMMARY_CRON=0 7 * * *` in `.env` and restart ccfleet to find a short summary on the dashboard every morning: what each project did in the last 14 hours and what is left for you. **Write One Now** makes one at any time.

ccfleet sends the recent prompts and answers of your sessions to Claude for this, with the same account the sessions use. That call has no tools, so nothing in those texts can make it act. It costs one short Claude call per summary. Check anything important in the session itself.

## Exact status and phone alerts

By default ccfleet reads each session's status from its terminal. To have Claude Code report it instead, add ccfleet's hook to your Claude Code settings:

```bash
node bin/ccfleet-install-hook.js --dry-run   # show the change first
node bin/ccfleet-install-hook.js
```

The hook also fills the event feed (`GET /api/events`) and makes phone alerts possible through ntfy or a webhook. Alerts are off until you configure them; see [docs/ENV_VARS.md](docs/ENV_VARS.md#phone-alerts). The hook sends no prompt or reply text. Details are in [docs/spec.md](docs/spec.md#event-feed).

## Use ccfleet from Claude (MCP)

`bin/ccfleet-mcp.js` is a local MCP server. Claude Desktop or Claude Code can use it to create, clone and list repos, start and stop sessions, set Start at boot and settings, manage scheduled prompts, and send work to other sessions and read their answers. It talks to ccfleet over the same URL you use for the dashboard, with any Cloudflare Access headers you give it. See [docs/mcp.md](docs/mcp.md).

## ⚠ Warning: CLAUDE_SKIP_PERMISSIONS

> **Do not set `CLAUDE_SKIP_PERMISSIONS=true` unless you fully understand what it does and accept all responsibility for the consequences.**

When enabled, every claude session launched by ccfleet receives the `--dangerously-skip-permissions` flag. This disables all permission prompts — claude can read, write, execute, and delete any file your user account can access, on any project, without asking first. There is no undo for deleted or overwritten files.

This flag exists for specific automated or headless workflows where interactive prompts are not possible. For normal use, leave it unset. The name "dangerously" is not a formality.

If only one or two projects need it, leave the global setting off and turn prompts off for those projects in their **Settings** dialog instead.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| Server exits with `Set GIT_ROOT, CCFLEET_ROOTS, or both` | No root configured | Set `GIT_ROOT` to the absolute path of your git directory |
| Server exits naming `CCFLEET_ROOTS` | Bad key, duplicate key, relative path, or two roots on one folder | Fix the entry the message names |
| `/api/projects` returns empty list | No root has direct child directories with a `.git/` entry | Confirm with `ls -la $GIT_ROOT/*/.git` |
| A project shows **name clash** | It shares a tmux session name with another project | Rename one of the folders |
| New session fails immediately on start | `--continue` against a project with no prior history | ccfleet detects this automatically — file a bug if it happens |
| New session "starts" but is invisible in Remote Control | Claude blocked on workspace-trust dialog | ccfleet pre-trusts new projects; if it still happens, `tmux attach -t <name>` to approve, then file a bug |
| `/readyz` returns 503 | `tmux` not on `PATH` | `brew install tmux` |
| Attach button is disabled | `TTYD_URL` not set | Start `ttyd` and set `TTYD_URL` in `.env` |
| Clone fails with `could not read Username` | Private HTTPS repo and no credential helper for the ccfleet user | Configure a git credential helper for that account, or use an SSH URL |
| Clone fails with `Host key verification failed` | The SSH host is not in `known_hosts` | Run `ssh -T git@<host>` once as the ccfleet user and accept the key |
| Clone or New repo returns "already exists" | A folder with that name is in the chosen root | Remove it yourself, or clone by hand into a different name |

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md).
