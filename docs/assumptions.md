# Assumptions

Non-obvious decisions made during ccfleet implementation. Each entry: assumption, why, recorded by, date.

---

- **Assumption:** Test coverage in v1 is limited to unit tests for input sanitization, the tmux command builder, and the project scanner. No integration tests, no end-to-end browser tests.
- **Why:** Single-user personal tool behind a VPN with a narrow API surface (4 routes). Sanitization is the only code path with security implications worth automating; everything else is shell-out plumbing that is easier to verify by manual walk-through. CLAUDE.md mandates tests for input handlers — those are covered. Broader test infrastructure is deferred to v2.
- **Recorded by:** Claude (Opus 4.7)
- **Date:** 2026-05-29

---

- **Assumption:** HTTP only, no TLS, for v1. Basic auth credentials traverse the VPN tunnel in clear text inside the encrypted VPN.
- **Why:** Service binds only to a pfSense VPN-reachable interface and is not exposed publicly. The VPN already provides transport encryption between client and server. Adding self-signed TLS adds setup friction (cert trust on phone) for marginal gain. Revisit if the service is ever exposed beyond the VPN.
- **Recorded by:** Claude (Opus 4.7)
- **Date:** 2026-05-29

---

- **Assumption:** Logs are emitted as JSON via `pino`. When `LOG_FILE` is set (the launchd and systemd installers set it), ccfleet writes that file itself and rotates it by size; otherwise it writes to stdout. No separate log aggregator or rotation daemon.
- **Why:** Single host, single user. Structured JSON keeps the door open for piping to a real aggregator later. The original setup had launchd append stdout to `ccfleet.log` with nothing rotating it; on one install it reached 240 MB. `newsyslog` and `logrotate` cannot fix that cleanly, because launchd holds the file open and neither can tell it to reopen, so rotation moved into the app. It reuses pino's own file writer and its `reopen()`, adding no dependency. Writes stay synchronous, as pino's stdout already was, so a fatal line logged just before `process.exit` reaches the disk. (Updated 2026-09-30.)
- **Recorded by:** Claude (Sonnet 4.6)
- **Date:** 2026-05-29

---

- **Assumption:** Static frontend assets (`index.html`, `app.js`, `style.css`) are served with `Cache-Control: no-cache` rather than long-lived immutable caching. API responses use `Cache-Control: private, no-store`.
- **Why:** No build step means no content-hashed filenames, so aggressive caching would force manual cache-busting on every edit. `no-cache` lets the browser revalidate cheaply (304s) while always reflecting the current file. API data is per-user and tmux state changes frequently — never cache.
- **Recorded by:** Claude (Opus 4.7)
- **Date:** 2026-05-29

---

- **Assumption:** Health endpoints (`/healthz`, `/readyz`, `/health`) are unauthenticated.
- **Why:** External uptime monitors (NodePing etc.) need to probe without credentials. The endpoints disclose only the names of dependencies already documented in this repository's spec — no secrets, paths, or version strings. Acceptable for a VPN-only service.
- **Recorded by:** Claude (Opus 4.7)
- **Date:** 2026-05-29

---

- **Assumption:** Session name sanitization replaces any character outside `[a-zA-Z0-9_-]` with `_`. Collisions (e.g. `nannylaura.com` and `nannylaura_com`) are detected at session creation time and rejected with 409.
- **Why:** tmux session names are constrained, and a regex-replace strategy is simpler than escaping. Collisions are rare in practice on a personal `~/git/` tree; an explicit 409 with the colliding session name is clearer than silent overwrite. Custom session names are deferred to v2 per spec.
- **Recorded by:** Claude (Opus 4.7)
- **Date:** 2026-05-29

---

- **Assumption:** `claude` is launched inside tmux with `--dangerously-skip-permissions --continue --model claude-sonnet-4-6 --effort medium --remote-control <prefix>-<originProjectName>` where `<prefix>` is `REMOTE_CONTROL_PREFIX` if set, otherwise `os.hostname()`. `--continue` is only included when prior session history exists for the project (a non-empty `~/.claude/projects/<encoded-path>/` directory containing at least one `.jsonl`); otherwise it is omitted because `--continue` against a fresh project causes claude to exit at startup.
- **Why:** The user runs claude on a remote always-on host and wants every fleet-launched session to attach to Anthropic's Remote Control surface under a stable, host-prefixed identifier. The identifier is derived from the git `origin` URL (e.g. `https://github.com/RealDougEubanks/ClaudeMarketplace` → `<hostname>-ClaudeMarketplace`) so it is stable across directory renames. If no `origin` remote is configured, the directory basename is used as a fallback. `--dangerously-skip-permissions` is the user's standing preference for this host.
- **How to apply:** When extending session creation logic, keep the existence check before adding `--continue`, validate the derived remote-control name against `[a-zA-Z0-9._-]+` before passing it as an argument, and never interpolate the origin URL itself into a shell command.
- **Recorded by:** Claude (Opus 4.7)
- **Date:** 2026-05-29

---

- **Assumption:** Before launching `claude`, ccfleet pre-trusts the target project by writing `projects[<absolute-path>].hasTrustDialogAccepted = true` into `~/.claude.json`. Existing fields on the project entry are preserved; the file is rewritten atomically via a temp-file rename with mode `0600`.
- **Why:** Claude's workspace-trust dialog is only suppressed in non-interactive mode (`-p` or non-TTY). Inside a detached tmux session it is interactive, so a fresh project blocks indefinitely on the prompt — which defeats the "one tap to start" goal. Pre-trusting is the same outcome as the user accepting the dialog once, just done up front by the caller.
- **How to apply:** Trust is granted unconditionally for any project under `GIT_ROOT`, because ccfleet's threat model already trusts everything in that directory. If the threat model widens (e.g. multi-user, or projects sourced from untrusted locations), revisit this — at that point trust should require an explicit per-project approval step.
- **Recorded by:** Claude (Opus 4.7)
- **Date:** 2026-05-29

---

- **Assumption:** All `execFile` calls to `tmux`, `git`, and `claude` have a 5-second timeout. Hung shell-outs return an error rather than blocking the request indefinitely.
- **Why:** CLAUDE.md mandates timeouts on every external call. `tmux` and filesystem calls should complete in milliseconds; 5s is a generous ceiling that catches pathological cases without false positives.
- **Recorded by:** Claude (Opus 4.7)
- **Date:** 2026-05-29

---

- **Assumption:** `pm2` was removed entirely from the project (previously a `devDependency`). ccfleet uses launchd (macOS) and systemd (Linux) exclusively as its service managers. There are no npm scripts wrapping pm2.
- **Recorded by:** Claude (Sonnet 4.6)
- **Date:** 2026-06-01

---

- **Assumption:** The `.env` editor exposes project environment files (which may contain API keys and secrets) via the web UI. The global JSON body limit was raised to `64kb` to accommodate typical `.env` files; individual routes still enforce tighter limits via Zod schemas (`content` capped at 65536 chars). Writes are atomic: a temp file with a random hex suffix and mode `0600` is written and then renamed over the target — no partial content is ever readable. The editor automatically appends `.env` to the project's `.gitignore` if not already covered.
- **Why:** A `.env` editor that writes insecure temp files or lacks a `.gitignore` guard could silently commit secrets if the user runs `git add .` in the project directory. The body limit increase is safe because all routes enforce per-field Zod caps that are tighter than the global limit.
- **How to apply:** Any future route that writes sensitive files should follow the same atomic-write pattern (`randomBytes` suffix, mode `0600`, unlink on failure) and should include a `.gitignore` guard where applicable.
- **Recorded by:** Claude (Sonnet 4.6)
- **Date:** 2026-06-01

---

- **Assumption:** Session reload (`POST /api/projects/:name/sessions/reload`) uses `tmux respawn-pane -k` to kill the running `claude` process and immediately relaunch it with `--continue` in the same pane. This is a process restart, not a true in-place env reload (Linux's `/proc/PID/environ` is write-once at `execve` time). The conversation history stored in the `.jsonl` file is untouched; from the user's perspective the session is continuous.
- **Why:** Environment variables are set at process startup and cannot be injected into a running process without OS-specific and fragile tricks. `respawn-pane -k` is the cleanest available mechanism: it reuses the same tmux window and working directory, so the user sees no visible session disruption.
- **How to apply:** `respawn-pane` with the `-k` flag requires tmux ≥ 3.0. If tmux version detection is ever added to the health check, include a version gate for this feature.
- **Recorded by:** Claude (Sonnet 4.6)
- **Date:** 2026-06-01

---

- **Assumption:** CI runs on pull requests into `main` and on `main` itself, but not on pushes to feature branches. Lint and tests are enforced locally by the hooks in `.githooks/`, installed via `scripts/install-hooks.sh`.
- **Why:** The previous configuration triggered on `push: ["**"]` *and* `pull_request`, so every branch push ran the full matrix twice — once for the push, once for the PR — then a third time on `main` after merge. Five separate jobs each performed their own checkout and `npm ci` for roughly three seconds of actual work. Feature-branch pushes are covered locally by the pre-commit and pre-push hooks; the PR run remains the enforcement boundary because hooks can be bypassed with `--no-verify`.
- **How to apply:** Keep the local hooks and the CI `verify` job checking the same things (`npm run lint`, `npm test`). If a check is added to one, add it to the other, or the fast local signal stops predicting the authoritative one.
- **Recorded by:** Claude (Opus 4.7)
- **Date:** 2026-08-03

---

- **Assumption:** Vulnerability scanning (`npm audit`, Trivy filesystem and image scans) runs on a weekly schedule in `.github/workflows/security.yml`, not on every commit. It also runs on pull requests that touch `package.json`, `package-lock.json`, or the Docker build inputs.
- **Why:** CVEs are published on their own schedule, not on the project's commit schedule. Per-commit scanning produced both false urgency and false confidence: an unrelated PR went red the morning CVE-2026-45447 was published against the base image's OpenSSL (see the 0.9.4 release notes), while a week with no commits received no scanning at all. A scheduled scan catches a new CVE within a week whether or not anyone is committing, and a dependency-touching PR is still scanned immediately.
- **How to apply:** To scan daily instead of weekly, change the cron in `security.yml` to `"0 6 * * *"`. Do not add vulnerability scanning back into `ci.yml` — a CVE published this morning is not a defect in the pull request that happens to be open.
- **Recorded by:** Claude (Opus 4.7)
- **Date:** 2026-08-03

---

- **Assumption:** The Docker image is built on `node:22-alpine` and no longer runs `npm install -g npm@latest`. CI and the security workflow also test on Node 22.
- **Why:** Node 20 reached end of life in April 2026. The unpinned global npm upgrade — originally added to pick up patched bundled dependencies — broke the image entirely the day npm 12 shipped, because npm 12 requires Node >=22 and refuses to install on Node 20. Nothing in the repository changed; the image rotted on its own and no one noticed, because image builds only ran on pull requests that happened to be open. The npm bundled with Node 22 is current, so the hand-rolled upgrade is unnecessary.
- **How to apply:** Do not reintroduce `npm install -g npm@latest` or any other unpinned `@latest` install in a Dockerfile — it makes the build non-reproducible and turns an upstream release into an outage. If a bundled dependency needs patching, pin the exact version and let the Trivy image scan in `security.yml` confirm it.
- **Recorded by:** Claude (Opus 4.7)
- **Date:** 2026-08-03

---

- **Assumption:** Authentication, authorization, and brute-force protection are out of scope for ccfleet. The operator supplies them at the network layer via Cloudflare Access, nginx, Tailscale, or an equivalent reverse proxy. The optional `BASIC_AUTH_USER`/`BASIC_AUTH_PASS` layer is a convenience, not the security boundary, and deliberately has no lockout or rate-limit-on-failure behaviour of its own.
- **Why:** ccfleet is a single-user control plane for tmux sessions on a personal machine. Building identity, sessions, and lockout into it would duplicate what the perimeter already does far better, and a half-implemented auth system invites more risk than it removes by implying a protection level that does not exist. The 2026-08-11 security audit raised unauthenticated `/health` access and the absence of brute-force protection on basic auth; both were reviewed and accepted as consequences of this boundary rather than defects.
- **How to apply:** Close findings that amount to "ccfleet should authenticate users." Treat findings about the proxy integration — `trust proxy` handling, forwarded-header spoofing, or perimeter bypass — as in scope. If ccfleet ever grows multi-user support, this assumption must be revisited first.
- **Recorded by:** Claude (Sonnet 4.6)
- **Date:** 2026-08-11

---

- **Assumption:** The `GIT_ROOT` bind mount in `docker-compose.yml` is read-write, not read-only.
- **Why:** It was originally mounted `read_only: true`, which silently broke the `.env` editor: `PUT /api/projects/:name/env` writes into each project directory and appends `.env` to that project's `.gitignore`. Under Docker every save failed with `EROFS`, surfaced only as a generic 500, and the user's edits were lost with no indication that the container configuration was the cause. The feature requires write access to `GIT_ROOT`; the mount has to reflect that.
- **How to apply:** Do not reintroduce `read_only: true` on this mount without first removing or reworking the `.env` editor. If read-only mounting is desired for a deployment, disable the editor rather than letting writes fail at runtime.
- **Recorded by:** Claude (Sonnet 4.6)
- **Date:** 2026-08-11

---

- **Assumption:** The frontend builds DOM nodes with `createElement`/`textContent` (via the `elem` helper in `public/app.js`) instead of assigning HTML strings to `innerHTML`.
- **Why:** The previous code interpolated values into `innerHTML` template literals and relied on an `escapeHtml` helper being applied at every interpolation point. That was correct as written, but it made XSS a one-forgotten-call mistake, with nothing in lint or tests to catch the omission — and `current_command` reaches the browser straight from `tmux` output without server-side allow-listing. Building nodes and assigning `textContent` makes the safe path the only path, and `escapeHtml` was deleted so it cannot be partially reapplied later.
- **How to apply:** Do not reintroduce `innerHTML` assignment in `public/app.js`. Use `elem(tag, className, text)` for new nodes and `replaceChildren()` to clear containers.
- **Recorded by:** Claude (Sonnet 4.6)
- **Date:** 2026-08-11

---

- **Assumption:** ccfleet sessions authenticate with the `claude` CLI's claude.ai subscription login. Long-lived `claude setup-token` tokens (`CLAUDE_CODE_OAUTH_TOKEN`) and API keys are unsupported, and `/health` reports them as `claude_auth: degraded`.
- **Why:** Token support was built on 2026-09-29 and dropped before merge after a side-by-side test on the Mac mini. With the token set, claude started a session but the banner read "Claude API" and Remote Control never came up. `claude mcp list` also lost all 17 claude.ai connectors. With the subscription login, the same launch showed `/remote-control is active`. Remote Control is the reason ccfleet exists. The token was meant to fix logins at boot, but that problem does not occur on this install: the CLI keeps its login in `~/.claude/.credentials.json` rather than the Keychain, and seven Remote Control sessions were running under the LaunchDaemon with FileVault on and nobody logged in at the console.
- **How to apply:** Do not add token or API-key auth for sessions. If boot-time auth fails on a host whose login is in the Keychain, fix it at the host (log in once over SSH so the CLI writes the credentials file), not with a token. `/health` exposes only `loggedIn` and `authMethod` from `claude auth status`; keep the email and org fields out of it.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-09-29

- **Assumption:** Autostart runs once each time ccfleet starts. It does not watch sessions afterwards, and it keeps its list in a per-user state file outside the repo.
- **Why:** The goal is that projects with scheduled tasks are running after a reboot. Starting once covers that, and it also covers a crash, since launchd and systemd restart ccfleet. A watchdog that restarted dead sessions would fight the Kill button and hide crash-looping sessions. The list is machine state, not configuration, so it lives in the platform's state directory (`~/Library/Application Support` on macOS, `$XDG_STATE_HOME` on Linux) where a `git pull` or a fresh clone can't touch it. Projects start one at a time because each start does a read-modify-write of `~/.claude.json` to pre-trust the project, and parallel starts would drop each other's entries. A corrupt list is never overwritten: the dashboard disables the toggles and names the error, since silently resetting it would drop sessions from the next boot.
- **How to apply:** If a watchdog is ever wanted, make it a separate opt-in that respects an explicit Kill. Keep all writes to `autostart.json` inside `setAutostart`, which serializes them.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-09-29

---

- **Assumption:** Per-project claude settings (model, effort, permission prompts) live in `project-settings.json` in ccfleet's state directory, not in a file inside each repo.
- **Why:** A file in the repo would travel with it. Anyone who can get a repo cloned onto this machine could commit a setting that turns on `--dangerously-skip-permissions` for their own code. Keeping the overrides in ccfleet's state directory means only someone with dashboard access can change them. For the same reason, creating or cloning a repo clears any autostart entry or override stored under that folder name: they belonged to an earlier repo and must not be inherited by a new one. A corrupt settings file blocks session starts instead of falling back to defaults, because falling back could quietly change a project's permission mode.
- **How to apply:** Do not add a per-repo config file that ccfleet reads for launch flags. New per-project options go through `lib/projectSettings.js` and its schema.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-09-29

---

- **Assumption:** Dashboard clones accept only `https://`, `ssh://`, and scp-style `user@host:path` URLs, refuse HTTPS URLs with embedded credentials, and never write into a folder that already exists.
- **Why:** git's `ext::` transport runs an arbitrary command, `file://` and local paths would let the dashboard copy any repo the ccfleet account can read, and hosts starting with `-` have been used to inject ssh options. `GIT_ALLOW_PROTOCOL=https:ssh` enforces the same list inside git. Plain `http://` is refused so code is never fetched without transport security. Tokens in URLs are refused because git stores the URL in `.git/config` and ccfleet logs it. The target folder is created with a non-recursive `mkdir` before git runs, so "already exists" is decided atomically and a race between two requests cannot land one clone on top of another. Recovering from a name clash (deleting the old folder, choosing another name) is left to the user outside the dashboard on purpose; a delete button would be the most destructive control in the app.
- **How to apply:** If `http://` or another transport is ever needed for a LAN git server, add it to both `validateCloneUrl` and `GIT_ALLOW_PROTOCOL` and record it here. Keep the reserve-then-clone order in `startClone`.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-09-29

---

- **Assumption:** `POST /api/projects/clone` returns 202 and runs git in the background; the dashboard polls `GET /api/clones`. Jobs are held in memory, at most three run at once, each is limited to 30 minutes, and finished jobs are kept for 15 minutes.
- **Why:** Cloudflare ends proxied requests after 100 seconds, so a synchronous clone of a large repo would show an error while git carried on. Background jobs report the real outcome. Memory is enough for a single-user tool; a restart mid-clone leaves a partial folder, which the runbook covers, and persisting jobs to resume them is not worth the complexity. Three concurrent clones bound disk and network use from a stray double-click or a script.
- **How to apply:** If clones need to survive restarts, persist the job list in the state directory and remove partial folders on startup, and update the runbook entry.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-09-29

---

- **Assumption:** Projects are grouped by **roots**: `GIT_ROOT` is the `default` root and `CCFLEET_ROOTS=key=path,...` adds more. The default root keeps unprefixed session names and bare-name state keys; other roots use `<key>-<name>` sessions and `<key>/<name>` keys. Paths come only from `.env`; display names and root defaults live in `roots.json`.
- **Why:** People split projects in different ways (clients, home and office, side projects), so root names are arbitrary labels and nothing in the code treats any name specially. Keeping `GIT_ROOT` as the default root means an existing install needs no migration: running tmux sessions keep their names and `autostart.json` and `project-settings.json` still apply. `/` cannot appear in a project name, which makes `<key>/<name>` unambiguous next to bare names. Paths decide where ccfleet may create and clone repos, so only the operator's config file sets them, never the dashboard. Nested roots are allowed (a folder of client repos inside `~/git` is a normal layout); the outer root skips any folder that is or holds another root, and `resolveProject` refuses that folder as a project, so nothing appears twice. Two roots on one folder are refused. The first version refused all nesting; that was relaxed on 2026-09-30 when it blocked `~/git/clients`. Folder browsing and drill-down were rejected: unbounded discovery is slow and widens the path-traversal surface, and a folder is not necessarily a category.
- **How to apply:** Resolve every project through `roots.resolveProject`, which validates the root, the name, and that the folder sits directly inside the root. Do not add a dashboard control that edits root paths. Changing a root key in `.env` orphans its state entries; that is documented rather than migrated automatically, because guessing which old entries belong to which new key could move a `skip_permissions` override onto the wrong repo.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-09-30

---

- **Assumption:** Two projects that map to the same tmux session name are both blocked from starting, rather than one winning.
- **Why:** Session names are how ccfleet finds a project's session. If `work-api` in the default root and `api` in root `work` could both start, one would attach to or be reported as the other's session, and Kill would act on the wrong one. Refusing both, with a **name clash** badge, makes the user rename a folder, which is cheap and unambiguous. The same check also covers the older `a.b` / `a_b` collision within one root.
- **How to apply:** Any new way of starting a session must go through `startProjectSession` in `server.js`, which checks for clashes.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-09-30

---

- **Assumption:** The API rate limit defaults to 600 requests per client IP per minute, configurable with `RATE_LIMIT_PER_MINUTE`.
- **Why:** The previous fixed limit of 120 was below what the dashboard itself uses: each open tab polls about six endpoints every five seconds (about 72 a minute), so two tabs, or one tab plus a phone, were rate-limited. 600 covers several tabs and still bounds a runaway script. Trips are logged as `rate_limit_tripped`.
- **How to apply:** If a change adds an endpoint to the 5-second poll, recount the per-tab rate and revisit the default.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-09-30

- **Assumption:** Session status (needs input, working, idle) is read from the visible text of each session's tmux pane, not from Claude Code hooks.
- **Why:** Pane text works for every running session today, with no change to the user's Claude settings and nothing to install per project. It costs one `tmux capture-pane` per session per poll, which is a few milliseconds each. Claude Code's screen isn't a documented interface, so the parser matches loosely (the "esc to interrupt" footer, permission and choice prompts, the "done" line after a turn), reads anything else as idle rather than guessing, strips control characters, and caps the detail line at 160 characters. Pane text can include prompt content, so it goes only to the dashboard and is never logged. Hooks remain the better long-term source and the project detail page will need them; if they're added, they should replace this parser rather than run alongside it.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-12-02

---

- **Assumption:** The project detail page reads Claude Code's session files under `~/.claude/projects/` directly, read-only, and returns only short labels and capped text from them.
- **Why:** These files are the only record of a conversation's tokens, tool calls and subagents that exists without installing hooks in every project. Their format is undocumented, so every field is optional, unknown records are skipped, and lines over 2 MB are skipped. Transcripts can reach tens of megabytes, so each file is read once and then only from where the last read stopped, with at most 64 files cached; a file over 64 MB is read from its last 8 MB and its token totals are marked partial. The files hold prompts, replies and tool input, some of which may be sensitive. ccfleet returns tool calls only as a label (Bash's description, a path relative to the project, a search pattern), strips control characters, caps every string at 200 characters, sends it only to the authenticated dashboard with `Cache-Control: private, no-store`, and never logs any of it; failures are logged by error code only. Plan usage on that page is parsed from Claude's own status line on screen and labelled as such, not fetched from any endpoint.
- **How to apply:** Anything new read from these files must go through `lib/transcript.js` with the same caps, and must not be logged.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-12-02

---

- **Assumption:** Scheduled prompts are typed into the session's pane with `tmux send-keys -l` followed by a separate Enter, and only when the pane parser reads the session as idle.
- **Why:** Typing into the pane is the only way to add a turn to a running interactive session without hooks, and it lands in the same conversation that Remote Control shows. Text is sent literally, so nothing in it can act as a tmux key name. Line breaks and control characters are removed first because Enter would submit a partial prompt and control characters act as keystrokes. A run is skipped, never queued, when claude is working or waiting for input: typing into a permission prompt could answer it. Testing showed that Claude Code queues typed text behind a startup dialog, so those dialogs now count as needs input. Prompt text is never logged; only the schedule ID and result are. Runs missed while ccfleet was down are dropped rather than replayed, so a restart never fires a burst of stale prompts.
- **How to apply:** Anything else that types into a session must go through `tmux.sendPrompt` and check the session's state first.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-12-03

---

- **Assumption:** The MCP server is a local stdio process that calls ccfleet's existing HTTP API, not an endpoint served by ccfleet.
- **Why:** The bridge has the same reach and the same validation as the dashboard, and adds no new listener or auth scheme on the host that runs sessions. A remote endpoint usable from claude.ai would be called from Anthropic's servers and would need to be reachable from the internet with its own tokens. The bridge implements only the part of MCP it needs (initialize, ping, tools/list, tools/call over newline-delimited JSON-RPC) instead of adding the SDK and its dependencies. Tools that stop work or delete data require `confirm: true`, and descriptions tell Claude to ask the user first. Credentials live in the MCP client's config env. The bridge never logs arguments, headers or responses, and it refuses header names and values that could inject extra headers.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-12-03

---

- **Assumption:** Renaming a project writes to Claude Code's own files: it moves the history folder, rewrites `cwd` in transcripts, and moves the `~/.claude.json` entry.
- **Why:** Claude finds a project's conversations by its path. Without these changes a renamed project loses `--continue` and its trust entry, which the user asked rename to keep. Only lines whose `cwd` is exactly the old path or under it change, and file modification times are restored because `--continue` picks the newest transcript. Everything touched is copied first (APFS clones, so cheap), and the last 10 backups are kept. Other Claude processes may write `~/.claude.json` at the same moment; the read-modify-write is kept short and the file is replaced atomically, which is how Claude itself writes it, but a write landing in that window could be lost. Rename is refused while the project's session runs, and session starts for the project are blocked for its duration. Verified end to end: a conversation started before a rename was resumed with `claude -p --continue` afterwards.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-12-03

---

- **Assumption:** The watchdog treats any disappearance of a watched session as a crash, except a Kill sent through ccfleet.
- **Why:** tmux can't tell ccfleet why a session ended. A Kill from the dashboard, the API or the MCP bridge is recorded before the session is stopped, so it is never undone. Stopping it any other way (`/exit`, `tmux kill-session`) gets it restarted; to stop it for good, use Kill or turn the setting off. Only sessions the watchdog has seen running are restarted, so turning the setting on never starts a session by itself. The Kill record lives in memory, and after a ccfleet restart only Start at boot decides what starts. One `tmux list-sessions` every 30 seconds runs only while at least one project has the setting on.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-12-03

---

- **Assumption:** Other machines are shown by having this ccfleet fetch each peer ccfleet's `/api/sessions`, read-only, rather than over SSH or from the browser.
- **Why:** Each host already knows its own sessions and has its own auth. Fetching server-side keeps the peers' service tokens out of the browser, and needs nothing on the peer beyond ccfleet itself. SSH from the main host would need keys to every machine and would duplicate tmux parsing remotely. Peer responses are treated as untrusted: they are schema-checked, strings are cleaned and capped, at most 200 sessions are shown per peer, and redirects are not followed. Actions on a peer's sessions stay on that peer's dashboard for now, so one host's credentials can never kill another host's work. Peer URLs and headers come only from `.env`, which the operator controls.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-12-03

---

- **Assumption:** A Claude Code input box holds a draft when the text after `❯` on its last prompt line is drawn without the dim attribute.
- **Why:** Claude Code shows a suggested next prompt in the same box, dimmed (SGR 2), and capture-pane without `-e` makes the two look identical. Typing a scheduled prompt into a draft would submit both. The terminal cursor would also work (it sits after a draft but at column 2 under a suggestion), but a draft with the cursor moved to the start would read as empty, while the dim check still catches it. Claude Code's screen is not a documented interface: if the suggestion stops being dimmed, scheduled runs are skipped with `INPUT_DRAFT` rather than typed into the box, which fails safe. Verified on Claude Code in tmux on 2026-12-03.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-12-03

---

- **Assumption:** A schedule waits at most 120 minutes for a busy session, and Run now on a waiting schedule answers 202 at once.
- **Why:** A schedule that waits longer than two hours should probably run at a different time. Holding an HTTP request open that long would hit proxy timeouts (Cloudflare closes at 100 seconds), so the run continues in the background and its result lands in `last_run`, as a timed run's does. One run per schedule at a time: a second request while one is waiting is skipped with `ALREADY_RUNNING`.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-12-03

---

- **Assumption:** A session may be stopped for a rename only when the pane looks idle, its input box is empty, and Claude's own `~/.claude/sessions/<pid>.json` does not say otherwise.
- **Why:** The pane alone misreads a working session when the footer is cut short. The session file is not a documented interface, so it can only add a refusal: if it is missing or unreadable, the pane decides. Commands Claude left running in the background may not show in either place, so the dialog says they stop too. ccfleet waits for the process to exit because Claude still writes its transcript and `~/.claude.json` on the way out, and those writes would land under the old path.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-12-16

---

- **Assumption:** Trust and history are looked up by the project's real path, resolved on each use rather than once at startup.
- **Why:** Claude keys both by its working directory with symlinks resolved. The disk behind a symlinked root may mount after ccfleet starts, so a path resolved at startup could be wrong until the next restart. Roots keep the path from `.env` for display and for containment checks.
- **Recorded by:** Claude (Opus 5.5)
- **Date:** 2026-12-16

---

- **Assumption:** Hook events decide a session's status, and the pane overrides them only when it shows that an event was missed or that a dialog is open. This replaces the earlier decision that hooks would replace the pane parser outright.
- **Why:** A hook can be lost: ccfleet may be restarting, the hook times out, or Claude Code does not send one (it skips `Interrupt` when queued messages end a turn). Status must not stay on working forever, and a scheduled prompt must never be typed into a dialog, so an open dialog always wins over a reported idle. In testing, Claude Code's own startup dialog appeared after `SessionStart` had reported the session idle. The pane is captured on each poll anyway for the detail line. A working claude redraws its spinner about once a second, so 30 seconds without output and without the working footer means the turn is over. Status is kept in memory only; after a ccfleet restart the pane decides until the next event.
- **How to apply:** Thresholds are constants at the top of `lib/sessionStatus.js`, and each rule has a case in `test/sessionStatus.test.js`.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** A hook event is tied to a tmux session by process ID (the hook's parent is claude), not by folder.
- **Why:** Several claude processes can run in one project folder, for example a `claude -p` job next to the interactive session, and each would otherwise change the other's status and send alerts. ccfleet starts claude as the pane's own process; for a claude typed into a shell, the parent process is compared. The process ID is used in memory and is not stored in the history. If neither matches, status comes from the pane and no alert is sent.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** The hook is a small Node script that picks out a few fields, rather than Claude Code's built-in HTTP hook.
- **Why:** The HTTP hook posts the full payload, including prompts, replies and tool input, needs the token in the settings file or environment, and is not supported for `SessionStart`. The script forwards only event names, IDs, the folder and short codes, and reads the token from a file only the user can read. Starting Node took 0.35 seconds on the test machine, so the hooks run with `async`, except `SessionEnd`. Background hooks can overtake each other; each sends its start time and an overtaken event does not change the status.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** The hook endpoint checks the socket address, the `Host` header, the absence of proxy headers, and a token, and sits outside basic auth.
- **Why:** The server listens on every interface, and a tunnel or reverse proxy on the same host also connects from loopback, so the address alone proves nothing. The token stops other local users and web pages. It is stored in the state directory rather than `.env`, so it is not passed on to sessions through the environment, and it is separate from the dashboard password because it only allows adding events. Another process running as the same user could read it and add false events; such a process can already control the tmux sessions directly.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** Event history is a single JSON Lines file that is also held in memory.
- **Why:** Events are small (about 170 bytes) and few, so 5 MB holds roughly 30,000 of them and a filter over the list is quick. Appending one line cannot damage older ones, and a line cut off by a crash is skipped on the next start. A database would add a dependency for no gain at this size. Event IDs are based on the clock so they keep rising even if the file is deleted.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** Alert URLs must use https unless they point at localhost, and alerts are sent only for sessions in tmux.
- **Why:** The ntfy topic and the token are secrets, and an alert may carry a project name. A self-hosted server on a VPN over plain http is refused; put it behind TLS or run it on the same host. The destination is read from the environment at startup, never from a request, and redirects are not followed, so the feature cannot be used to reach other hosts. Before sending, ccfleet checks that the session still needs input, because `PermissionRequest` also fires for calls that Claude Code goes on to deny by itself. That check needs a tmux session.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** The dashboard shows each session as a stoplight with no measure of progress.
- **Why:** A session has a state, not a finish line. Position, a symbol and a text label carry the same meaning as the color. Lights keep name order instead of sorting by urgency, so each project stays in one place; the "Needs you" list is the sorted view.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** The dashboard counts output tokens only.
- **Why:** Cache reads make up most input tokens and grow with every tool call, so a total would mostly show conversation length. Output is closer to work done.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** A question is answered in Claude or the terminal; the dashboard has no answer buttons yet.
- **Why:** Answering from the page means pressing keys in a live dialog that may have changed since it was drawn. That needs its own check that the dialog is still the same one.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21


---

- **Assumption:** Whether a project accepts prompts from agents can be changed only by a command run in a terminal on the ccfleet host, not through the API or the dashboard.
- **Why:** ccfleet does not authenticate people, so an API route the dashboard could use is one an agent could use. The command needs a terminal and the project's name typed back, which stops an accidental or casually injected change. It does not stop a session with a shell on the host: that session runs as the same user and could edit the state file or type into tmux itself. Limits are constants rather than `.env` settings because ccfleet's `.env` can be edited through its own API when ccfleet sits in one of its roots.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** A schedule or settings request is the user's when it has an `Origin` header and no `X-Ccfleet-Sender`, and an agent's otherwise.
- **Why:** `create_schedule` and `run_schedule` could already type any prompt into any session, which would bypass the new setting. Browsers add `Origin` to a page's own POST and PUT (checked with Chrome under ccfleet's `no-referrer` policy); the MCP bridge, including copies installed before this change, and scripts do not. Only its presence is checked, because a proxy may rewrite the host. It can be forged. Schedules stored earlier do not say who wrote them, so they count as the user's and keep running.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** An agent may still run, re-time, pause and delete schedules whose prompt the user wrote, in any project.
- **Why:** The text is the user's, so no instructions spread that way, and people manage schedules through MCP today. These runs have no hop or hourly limit; each still needs an idle session with an empty input box.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** Hops are counted from what a session received in the last 2 hours, not from what its current turn was started by.
- **Why:** A background task or wakeup can start a new turn that no longer shows the original prompt, which would reset an exact count. Counting by time can overcount: a session the user prompts directly within two hours of an agent's prompt still counts as part of that chain. A turn that sends its first prompt more than two hours after it was prompted is undercounted. The sender's name is a claim, so the per-project and per-host rate limits, which do not use it, are the ones that hold against a dishonest sender.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** The end of an answer is read from Claude Code's transcript: the message's id at the start of a prompt record, then a `turn_duration` record, or a final `stop_reason` with claude no longer working on screen.
- **Why:** Right after a prompt is typed the screen still looks idle, so the screen alone would report "finished" too early. The transcript format is undocumented; if it changes, waits time out and replies come back `not_matched` instead of wrong. Verified on Claude Code 2.1.353, where `stop_reason: end_turn` is written on the thinking block before the text exists.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** Prompts are typed in pieces of 500 characters, 20 ms apart.
- **Why:** On Claude Code 2.1.353, 700 characters at once arrived as typing and 900 as a paste; 4000 became four pastes, and identical ones were dropped. Pieces of 250, 400 and 500 characters were all recorded exactly. A full-length prompt takes about a second and a half to type, during which someone attached to the session could type into the same box.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-21

---

- **Assumption:** Files in `<state dir>/tasks` are untrusted even though only the same user can write there.
- **Why:** Their text can come from outside, such as a repo name or a server's reply. Each file is opened without following symlinks, limited to 16 KB and checked against a strict schema, and its text is only ever shown as text. A bad file is listed by name and error code and never breaks a page, so one broken job cannot hide the others.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-22

---

- **Assumption:** The overnight summary is written by a one-off Claude call without tools, not by a coordinator session.
- **Why:** It reads the answers of every session, and those can quote web pages, issues or mail that try to give instructions. A session with ccfleet's tools could act on them; a call without tools can only write a wrong summary. It also needs no extra project, no running session and no project opened to agents. The coordinator can read the result with `get_summary`.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-22

---

- **Assumption:** Numbers in the summary come from ccfleet's event history, never from Claude, and the summary is off until a time is set.
- **Why:** Facts stay right when the text is wrong or missing. It is off by default because it sends text from all projects to Claude in one request and uses the account's allowance, which the owner should choose. The sessions' text already went to the same account when they ran.
- **Recorded by:** Claude (Opus 5.6)
- **Date:** 2026-12-22
