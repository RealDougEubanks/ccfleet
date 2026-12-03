# ccfleet MCP server

`bin/ccfleet-mcp.js` is a local MCP server. Claude Desktop and Claude Code can use it to manage a ccfleet host. It runs on the machine where Claude runs and talks to ccfleet over its normal HTTP API, so ccfleet itself exposes nothing new. Anything the dashboard can reach, the bridge can reach too: over your VPN, Tailscale, or a Cloudflare tunnel with Access service-token headers.

## Tools

| Tool | What it does |
|------|--------------|
| `list_projects` | Projects with root, session name and whether a session is running. Optional name filter. |
| `list_sessions` | Running sessions and what each is doing (`needs_input`, `working`, `idle`, `exited`). |
| `get_project` | One project's detail: status, conversation, tokens, subagents, changed files, settings, schedules, recent activity. |
| `start_session` | Starts a session (continues the last conversation). |
| `kill_session` | Stops a session. Needs `confirm: true`. |
| `create_repo` | `git init` a new folder in a root. Refuses existing names. |
| `clone_repo` / `list_clones` | Clones in the background and reports progress. Refuses existing names. |
| `rename_project` | Renames a project and moves its Claude history and ccfleet state. Needs `confirm: true`; the session must be stopped. |
| `set_start_at_boot` | Turns Start at boot on or off. |
| `set_project_settings` | Model, effort and permission-prompt overrides (`null` inherits). |
| `list_schedules`, `create_schedule`, `update_schedule`, `delete_schedule`, `run_schedule` | Scheduled prompts. Delete needs `confirm: true`. |

## Install

On the machine where Claude runs:

```sh
git clone https://github.com/RealDougEubanks/ccfleet.git ~/ccfleet
cd ~/ccfleet && npm ci --omit=dev
```

It needs Node 20 or later and has no dependencies beyond ccfleet's own.

## Configure

| Variable | Required | Meaning |
|----------|----------|---------|
| `CCFLEET_URL` | yes | ccfleet's address, e.g. `https://ccfleet.example.com` or `http://100.64.0.5:3001` |
| `CCFLEET_HEADERS` | no | JSON object of extra request headers, e.g. Cloudflare Access service-token headers |
| `CCFLEET_BASIC_AUTH` | no | `user:password` when ccfleet uses `BASIC_AUTH_USER` / `BASIC_AUTH_PASS` |
| `CCFLEET_TIMEOUT_MS` | no | Per-request timeout, 1000 to 120000 (default 20000) |

For Cloudflare Access, create a service token in Zero Trust → Access → Service Auth and add it to the application's policy with a **Service Auth** rule. Then:

```json
{"CF-Access-Client-Id": "<id>.access", "CF-Access-Client-Secret": "<secret>"}
```

The bridge warns on stderr if it would send credentials over plain `http` to a host that isn't local.

### Claude Code

```sh
claude mcp add ccfleet --scope user \
  -e CCFLEET_URL=https://ccfleet.example.com \
  -e 'CCFLEET_HEADERS={"CF-Access-Client-Id":"<id>.access","CF-Access-Client-Secret":"<secret>"}' \
  -- node ~/ccfleet/bin/ccfleet-mcp.js
```

### Claude Desktop

In `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "ccfleet": {
      "command": "node",
      "args": ["/Users/you/ccfleet/bin/ccfleet-mcp.js"],
      "env": {
        "CCFLEET_URL": "https://ccfleet.example.com",
        "CCFLEET_HEADERS": "{\"CF-Access-Client-Id\":\"<id>.access\",\"CF-Access-Client-Secret\":\"<secret>\"}"
      }
    }
  }
}
```

The service-token secret ends up in that config file. Keep the file readable only by you (`chmod 600`), and use a token you can revoke on its own.

## Errors

Tool errors come back as text Claude can read: ccfleet's own message (for example "already exists in this root"), or one of the bridge's:

- **redirected the request**: Cloudflare Access sent a login page, so the headers are missing or wrong.
- **non-JSON**: `CCFLEET_URL` points somewhere else.
- **cannot reach ccfleet**: the network path is down.

The bridge logs one JSON line per tool call to stderr, with the tool name, result and timing. It never logs arguments, headers or responses.
