# Coordinator: one session that works through the others

A coordinator is a Claude session that uses ccfleet's MCP tools to answer "what is stuck?", hand work to other sessions and collect the results. Its role is defined in [`agents/ccfleet-coordinator.md`](../agents/ccfleet-coordinator.md), a Claude Code agent file. It has the ccfleet tools for looking, sending, waiting and reading, and nothing else: no shell, no file edits, and none of the tools that kill, rename, schedule or change settings.

## Set up

1. Add the MCP server, as in [mcp.md](mcp.md). The name must be `ccfleet`; the agent file refers to its tools by that name.
2. Copy the role to where Claude Code finds it, for every project or for one:

   ```sh
   mkdir -p ~/.claude/agents
   cp ~/ccfleet/agents/ccfleet-coordinator.md ~/.claude/agents/
   ```

3. Open the projects it may send work to. On the ccfleet host, in a terminal, as the user ccfleet runs as:

   ```sh
   cd ~/ccfleet
   node bin/ccfleet-agent-prompts.js on my-project          # --root <key> for another root
   node bin/ccfleet-agent-prompts.js off my-project
   node bin/ccfleet-agent-prompts.js list
   ```

   `on` asks you to type the project's name, and warns if the project's permission prompts are off. Changes apply at once. Under Docker, run it with `docker exec -it`. If the service sets `CCFLEET_STATE_DIR` or the roots outside `.env`, set the same values for this command.

4. Start it: `claude --agent ccfleet-coordinator`.

Give the coordinator its own folder. While it works, its own session is busy, so it cannot be sent anything, and it should not hold a project's files.

## What to ask

- "What is stuck?"
- "What happened overnight?"
- "Ask the api session to run its tests and report the failures."
- "Ask web and api which Node version they use, and compare."

It leaves merging, deploying, deleting and anything other people will see to you, and does not answer questions that sessions are asking you.

## What protects you, and what does not

An agent that reads something hostile may pass it on. ccfleet limits how far that goes:

| Limit | How |
|---|---|
| Off by default | A project takes prompts from agents only after you run the command above. The setting is in ccfleet's state directory, never in the project's repo, and no API request or MCP tool can turn it on. |
| Never over you | A prompt is typed only when claude is idle and the input box is on screen and empty. It is refused while claude works, asks you something, or your unsent text is in the box. |
| Marked | Every prompt starts and ends with a random id that is chosen after ccfleet has the text, and says it was not typed by the user. Text containing ccfleet's marker is refused. |
| Short chains | At most 2 hops: a prompt to A, and from A to B. For two hours after a session receives an agent's prompt, whatever it sends counts as the next hop. |
| Rate limits | Per hour: 30 prompts from one sender, 12 to one project, 60 on the host. They survive a restart. |
| Schedules too | A schedule whose prompt an agent wrote follows the same rules each time it runs. |
| Permission prompts | In a project that takes agents' prompts, an agent cannot turn permission prompts off through ccfleet. |
| Audit log | Every send, refusal and read is logged with `"audit":true`: ids, sender, size and SHA-256, never the text. `LOG_LEVEL` does not silence it. |

What these do not do:

- **The sender is a claim.** The MCP bridge reports its host name and tmux session, and ccfleet turns that into a project name. Any program that can reach ccfleet can send a different name or none. By doing so it can start a new chain at hop 1 and get a fresh per-sender allowance. The per-project and per-host rate limits do not depend on the name.
- **A bridge that is not in tmux on the ccfleet host** (Claude Desktop, another machine, ccfleet in Docker) is known only by host name, so its hop count always starts at 1.
- **"Agent" is also a guess.** ccfleet treats a schedule or settings request as the dashboard's when it carries the `Origin` header browsers add, and as an agent's otherwise. A program that forges the header is taken for the dashboard.
- **A session with a shell on the ccfleet host is not contained.** It runs as the same user, so it can type into tmux or edit ccfleet's state files directly. Keep permission prompts on in projects that read untrusted content.
- **Marking informs the model; it does not bind it.** A session may still do what a prompt asks, with whatever permissions it has. Open a project with its permission prompts off only if you accept that.
- **A hash of a short, guessable text can be reversed by guessing.** Treat the audit log as private.
