# ToDo

## Next up (in priority order)

- [x] **Focus layout** — done on `feature/focus-layout`. Status comes from the tmux pane (see docs/assumptions.md); a Claude Code hook channel is still wanted for the detail dashboard.
- [x] **Project detail dashboard** — done on `feature/focus-layout`. Left out: the task-list panel (no session in use writes one) and a "tokens today" tile. Status still comes from the pane; a hook channel would make it exact.
- [ ] **Scheduled prompts into a running session** — send a prompt into an existing conversation on a cron-style schedule (tmux `send-keys` into the pane), so recurring agent passes need no hand-made LaunchDaemons. Skip the run if the session is busy or waiting for input.
- [ ] **MCP server for ccfleet** — tools for Claude on the desktop to list projects and sessions, create and clone repos, rename a repo, start and kill sessions, set Start at boot and settings, and add scheduled prompts. Same validation, auth and logging as the HTTP API; destructive tools (kill, rename) need explicit confirmation arguments. Transport: a local stdio MCP server on the desktop that calls ccfleet's HTTP API over the VPN or a Cloudflare tunnel, with configurable request headers for Access; nothing new is exposed on ccfleet. A remote `/mcp` endpoint can come later if claude.ai connectors are wanted.
- [ ] **Rename a project** — one action that renames the folder and moves everything keyed by its path: Claude's history folder under `~/.claude/projects/` (with recorded `cwd` values rewritten and file times preserved, or `--continue` picks the wrong conversation), its `~/.claude.json` entry, ccfleet's autostart and settings keys, the tmux session, and the session's names in Claude: the Remote Control name and the conversation title. Refuse while a session is running and back up first.
- [ ] **Terminal preview on the detail page** — the last 30 lines of the pane, read-only, control characters stripped, refreshed with the page.
- [ ] **PR and CI status on the detail page** — for PRs a conversation opened, show open, merged or closed and the check results, using `gh` with a timeout and a short cache.
- [ ] **Restart a session if it dies** — opt-in per project, meant for Start at boot sessions. Back off between restarts and mark the project failed after repeated crashes; never restart a session the user killed from the dashboard.
- [ ] **Multi-machine view** — one dashboard showing the Claude sessions on other hosts too, including hosts that run a single Remote Control session in tmux today. Each host keeps its own auth; decide between a small ccfleet agent on each host and SSH from the main instance.
- [ ] **iOS app** — native SwiftUI client for the ccfleet API, following Apple's HIG. Per-server custom request headers (Cloudflare Access service-token `CF-Access-Client-Id` / `CF-Access-Client-Secret`, or any header) stored in the Keychain, so it works through a Cloudflare tunnel outside the VPN. Session list with status, detail page, start, kill and Open in Claude. Separate repo.
- [ ] **Usage per session** — tokens per conversation are on the detail page. Still open: a cost estimate, and totals across conversations or days.
- [x] **CPU, memory and disk per project** — on the detail page.
- [ ] **Plan usage left in the 5-hour and weekly windows** — the detail page shows the percentages when Claude's status line prints them; nothing shows otherwise. Still research: find a supported source for the remaining allowance (what Claude Code's `/usage` reads) before building anything; do not scrape undocumented endpoints.
- [ ] **Mobile layout pass** — test the dashboard at phone width with 20+ sessions. The topbar overflow at 400px is fixed.

## Backlog (later)

- [ ] **Hook-based session status** — an optional Claude Code hook that reports status to ccfleet, replacing pane parsing when present. Would also make needs-input alerts exact.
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
