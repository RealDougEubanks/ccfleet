# ToDo

## Next up (in priority order)

- [x] **Focus layout** — done on `feature/focus-layout`. Status comes from the tmux pane (see docs/assumptions.md); a Claude Code hook channel is still wanted for the detail dashboard.
- [x] **Project detail dashboard** — done on `feature/focus-layout`. Left out: the task-list panel (no session in use writes one) and a "tokens today" tile. Status still comes from the pane; a hook channel would make it exact.
- [x] **Scheduled prompts** — done: cron schedules per project on the detail page, typed into the session with `tmux send-keys`, skipped when the session is busy.
- [x] **Scheduled tasks on the project page** — done: jobs run by launchd, cron or systemd, with their last result and a missed badge. Still open: run history and a log viewer. Specification: [scheduledTasksSpec.md](scheduledTasksSpec.md).
- [x] **MCP server for ccfleet** — done as a local stdio bridge (`bin/ccfleet-mcp.js`, `docs/mcp.md`). A remote `/mcp` endpoint can come later if claude.ai connectors are wanted.
- [x] **Rename a project** — done: folder, Claude history with `cwd` rewritten, `~/.claude.json`, ccfleet state and the Remote Control name, with backup and rollback. Verified that `claude --continue` resumes the conversation after a rename.
- [x] **Terminal preview on the detail page** — done.
- [x] **PR and CI status on the detail page** — done, via `gh` on the ccfleet host.
- [x] **Restart a session if it dies** — done: opt-in per project in Settings, with backoff and a crash-loop limit; a ccfleet Kill is never undone. A session stopped outside ccfleet (`tmux kill-session`, `/exit`) is treated as a crash.
- [x] **Multi-machine view** — done as peers: each host runs ccfleet, and one dashboard reads the others' `/api/sessions` server-side (`CCFLEET_PEERS`). Read-only for now; starting or stopping a peer's sessions happens on its own dashboard (the **Dashboard** link). Hand-started Claude sessions in tmux are listed too.
- [x] **Agent tools** — done: `send_prompt`, `wait_for_session` and `read_reply` over MCP and `/api/v1`, off per project until opened on the host, plus a coordinator role (`docs/coordinator.md`).
- [ ] **Agent prompts in the dashboard** — show which projects accept them, and mark schedules an agent wrote. Turning it on from the dashboard first needs a way to tell the user from a program, such as a verified Cloudflare Access identity.
- [ ] **iOS app** — native SwiftUI client for the ccfleet API, following Apple's HIG. Per-server custom request headers (Cloudflare Access service-token `CF-Access-Client-Id` / `CF-Access-Client-Secret`, or any header) stored in the Keychain, so it works through a Cloudflare tunnel outside the VPN. Session list with status, detail page, start, kill and Open in Claude. Separate repo.
- [ ] **Usage per session** — tokens per conversation are on the detail page. Still open: a cost estimate, and totals across conversations or days.
- [x] **CPU, memory and disk per project** — on the detail page.
- [ ] **Plan usage left in the 5-hour and weekly windows** — the detail page shows the percentages when Claude's status line prints them; nothing shows otherwise. Still research: find a supported source for the remaining allowance (what Claude Code's `/usage` reads) before building anything; do not scrape undocumented endpoints.
- [ ] **Mobile layout pass** — test the dashboard at phone width with 20+ sessions. The topbar overflow at 400px is fixed.

## Backlog (later)

- [x] **Hook-based session status** — done: `bin/ccfleet-install-hook.js` adds the hook, events are kept in an event feed (`/api/events`), and the pane is the fallback. Still open: showing the feed in the dashboard, starting schedules from events, and hooks from sessions outside the container when ccfleet runs in Docker.
- [ ] **Major dependency upgrades** (from Dependabot #16, closed): Express 5 (route path syntax, `req.query` is a getter, promise-aware handlers), dotenv 18, express-rate-limit 8, pino 10 and pino-http 11. Do them in one branch with the full server suite, since Express 5 changes how routes and errors behave.
- [ ] **Remote Control names across roots** — a non-default root's sessions are named `<prefix>-<root>-<origin>`, which can equal a default-root project whose origin is literally `<root>-<origin>`. Rare, but both sessions then show the same name in the Claude apps. Fix by including the root for every root or using a separator origins can't contain; either renames existing sessions in the apps, so ship it with a release note.
- [x] **Phone notifications** — done for ntfy and a JSON webhook. Pushover and Slack need their own payloads and are not supported.
- [ ] **Alert provider in `/health`** — a wrong alert URL or token shows only as `alert_failed` in the log.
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
