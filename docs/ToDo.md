# ToDo

## Next up (in priority order)

- [ ] **Focus layout** (mockup approved): "needs input" status, project search with per-root cards in place of the full project list, active sessions grouped by root with collapsible headers, one-line rows with a ⋯ menu. Needs a reliable way to tell "waiting for input" from "working": compare reading the tmux pane for Claude's prompt against a Claude Code `Notification`/`Stop` hook that reports state to ccfleet.
- [ ] **Project detail dashboard** (mockup approved): one page per session with status and the pending question, usage tiles, the main session and each subagent with its task and last action (expand for recent steps), the session's task list, files changed, a filterable activity timeline, and past conversations with the one `--continue` will open marked. Read-only parsing of `~/.claude/projects/<encoded path>/<session>.jsonl` and `<session>/subagents/agent-*.jsonl` + `.meta.json`; the format is undocumented, so parse defensively, skip unknown record types, and show "unknown" rather than guess. Read only the tail of large transcripts. Prompt and reply text stays on this page and never goes to logs. Shares the hook channel and usage numbers with the focus layout and the usage/resource items below; leave the plan-window tile out until that item has a supported source.
- [ ] **Restart a session if it dies** — opt-in per project, meant for Start at boot sessions. Back off between restarts and mark the project failed after repeated crashes; never restart a session the user killed from the dashboard.
- [ ] **Scheduled prompts into a running session** — send a prompt into an existing conversation on a cron-style schedule (tmux `send-keys` into the pane, or the hook channel above), so recurring agent passes need no hand-made LaunchDaemons. Skip the run if the session is busy or waiting for input.
- [ ] **Usage per session** — cost and tokens per session, read from Claude Code's own session data under `~/.claude/projects/`.
- [ ] **CPU, memory and disk per project** — CPU and memory by summing the process tree under each tmux pane's PID (`ps`); disk as the project folder's size, computed in the background and cached, since `du` on large repos is slow.
- [ ] **Plan usage left in the 5-hour and weekly windows** — research first: find a supported source for the remaining allowance (what Claude Code's `/usage` reads) before building anything; do not scrape undocumented endpoints.
- [ ] **Mobile layout pass** — test the dashboard at phone width with 20+ sessions; fix the existing topbar overflow at 400px.
- [ ] **Rename a project** — one action that renames the folder and moves everything keyed by its path: Claude's history folder under `~/.claude/projects/` (with recorded `cwd` values rewritten and file times preserved, or `--continue` picks the wrong conversation), its `~/.claude.json` entry, ccfleet's autostart and settings keys, and the tmux session. Refuse while a session is running and back up first.

## Backlog (later)

- [ ] **Major dependency upgrades** (from Dependabot #16, closed): Express 5 (route path syntax, `req.query` is a getter, promise-aware handlers), dotenv 18, express-rate-limit 8, pino 10 and pino-http 11. Do them in one branch with the full server suite, since Express 5 changes how routes and errors behave.
- [ ] **Remote Control names across roots** — a non-default root's sessions are named `<prefix>-<root>-<origin>`, which can equal a default-root project whose origin is literally `<root>-<origin>`. Rare, but both sessions then show the same name in the Claude apps. Fix by including the root for every root or using a separator origins can't contain; either renames existing sessions in the apps, so ship it with a release note.
- [ ] **Phone notifications** when a session needs input (Pushover, ntfy or Slack webhook).
- [ ] **Last-activity preview** — the session's last line of output on its card.
- [ ] **Git status per project** — branch, uncommitted changes, ahead/behind.
- [ ] **Pinned projects** at the top of the project search.

## Authentication & Security

- [ ] **Rate-limit the `/health` deep-check endpoint separately** (`server.js`)
  `/health` runs child processes (`tmux -V`, `claude --version`) on every call and is unauthenticated with no rate limit. Apply a tighter limiter (e.g. 10 req/min) to `/health` only, keeping `/healthz` and `/readyz` fully open for uptime monitors.

- [ ] **Add `requireJson` to `DELETE /api/sessions/:name`** (`server.js:252`)
  All other mutating routes use `requireJson` as a CSRF guard; DELETE is the only exception. Browsers require a CORS preflight for cross-origin DELETEs (which the server does not grant), but adding `requireJson` is consistent and closes the gap for non-browser callers.

- [x] **Per-project `CLAUDE_SKIP_PERMISSIONS` override** — done as per-project and per-root Settings, stored in ccfleet's state dir rather than the repo so a cloned repo cannot turn prompts off for itself.

- [ ] **Read Cf-Access-Jwt-Assertion header to populate user identity in GUI**
  After Cloudflare Access is in front of the server, the `Cf-Access-Jwt-Assertion` JWT is injected on every request. Parse it server-side (verify signature against the Cloudflare JWKS endpoint for the Access application), extract the `email` claim, and pass it through `/api/config` so the header can show `@<email>`. No client-side JWT handling — verify only on the server.
  See: https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/

## Distribution

- [ ] **Docker Hub publish pipeline**
  Add a GitHub Actions workflow (`.github/workflows/publish.yml`) that builds and pushes a multi-arch image (`linux/amd64`, `linux/arm64`) to Docker Hub on every push to `main` and on version tags (`v*`). Steps:
  1. Log in with `docker/login-action` using `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` repository secrets.
  2. Generate tags with `docker/metadata-action`: `latest` on `main`, `v1.2.3` + `v1.2` + `v1` on semver tags.
  3. Build and push with `docker/build-push-action` using `platforms: linux/amd64,linux/arm64` and `push: true`.
  4. Run a Trivy image scan (`aquasecurity/trivy-action`) against the pushed digest before the job completes — fail the workflow if HIGH or CRITICAL findings are present.
  5. Repository secrets needed: `DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN` (use a scoped access token, not the account password).
  6. Separate publish job from the existing CI jobs so a scan failure blocks publish but not test/lint.

## Multi-agent support

- [ ] **opencode integration** — see `docs/MULTI_AGENT_PLAN.md`
- [ ] **codex-cli integration** — see `docs/MULTI_AGENT_PLAN.md`
