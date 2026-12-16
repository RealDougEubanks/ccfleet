'use strict';

// MCP tools exposed by the ccfleet bridge. Each tool validates its
// arguments, calls the ccfleet API and returns a compact JSON result.
// Destructive tools require `confirm: true`.

const { z } = require('zod');
const { BridgeError } = require('./client');

const name = z.string().min(1).max(64).describe('Project folder name');
const root = z.string().min(1).max(24).optional().describe('Root key; omit for the default root');
const confirm = z.literal(true).describe('Must be true. Ask the user before setting it.');
const scheduleId = z.string().regex(/^[a-f0-9]{12}$/).describe('Schedule ID from list_schedules');

function q(params) {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) s.set(k, v);
  const str = s.toString();
  return str ? `?${str}` : '';
}

const projectPath = (args, suffix) => `/api/projects/${encodeURIComponent(args.name)}/${suffix}${q({ root: args.root })}`;

async function findProject(client, args) {
  const { projects } = await client.get('/api/projects');
  const rootKey = args.root;
  const p = projects.find((x) => x.name === args.name && (rootKey === undefined ? true : x.root === rootKey));
  if (!p) throw new BridgeError('NOT_FOUND', `no project "${args.name}"${rootKey ? ` in root "${rootKey}"` : ''}`);
  return p;
}

const TOOLS = [
  {
    name: 'list_projects',
    description: 'List git projects ccfleet knows about, with root, session name and whether a session is running. Optional case-insensitive name filter.',
    schema: z.object({ query: z.string().max(100).optional(), root }).strict(),
    async run(client, args) {
      const [{ projects, root_errors: rootErrors }, { sessions }] = await Promise.all([client.get('/api/projects'), client.get('/api/sessions')]);
      const running = new Set(sessions.map((s) => s.key));
      const needle = (args.query || '').toLowerCase();
      const list = projects
        .filter((p) => (!args.root || p.root === args.root) && p.name.toLowerCase().includes(needle))
        .map((p) => ({ name: p.name, root: p.root, session_name: p.session_name, running: running.has(p.key), name_clash: p.session_conflict }));
      return { total: list.length, projects: list.slice(0, 200), truncated: list.length > 200, root_errors: rootErrors };
    },
  },
  {
    name: 'list_sessions',
    description: 'List running Claude sessions and what each is doing (needs_input, working, idle, exited).',
    schema: z.object({}).strict(),
    async run(client) {
      const { sessions } = await client.get('/api/sessions');
      return sessions.map((s) => ({
        project: s.project_name, root: s.root, session_name: s.session_name, state: s.activity && s.activity.state,
        detail: s.activity && s.activity.detail, started_at: s.started_at, last_activity_at: s.last_activity_at,
      }));
    },
  },
  {
    name: 'get_project',
    description: 'Details for one project: session status, current conversation, token use, subagents, changed files, settings, schedules and recent activity.',
    schema: z.object({ name, root }).strict(),
    async run(client, args) {
      const d = await client.get(projectPath(args, 'detail'));
      return { ...d, timeline: (d.timeline || []).slice(0, 20), agents: (d.agents || []).map((a) => ({ ...a, steps: undefined })) };
    },
  },
  {
    name: 'start_session',
    description: 'Start a Claude session for a project (continues its last conversation if there is one).',
    schema: z.object({ name, root }).strict(),
    run: (client, args) => client.post('/api/sessions', { project_name: args.name, root: args.root }),
  },
  {
    name: 'kill_session',
    description: 'Stop a project\'s running Claude session. Destructive: interrupts any work in progress.',
    schema: z.object({ name, root, confirm }).strict(),
    async run(client, args) {
      const p = await findProject(client, args);
      await client.del(`/api/sessions/${encodeURIComponent(p.session_name)}`);
      return { killed: p.session_name };
    },
  },
  {
    name: 'create_repo',
    description: 'Create a new empty git repo (git init, no remote) in a root. Refuses names that already exist.',
    schema: z.object({ name, root }).strict(),
    run: (client, args) => client.post('/api/projects', { name: args.name, root: args.root }),
  },
  {
    name: 'clone_repo',
    description: 'Clone a git repo (https, ssh or git@host:owner/repo) into a root in the background. Refuses names that already exist. Check progress with list_clones.',
    schema: z.object({ url: z.string().min(1).max(600), name: z.string().min(1).max(64).optional(), root }).strict(),
    run: (client, args) => client.post('/api/projects/clone', args),
  },
  {
    name: 'list_clones',
    description: 'Clones started recently and their status.',
    schema: z.object({}).strict(),
    run: (client) => client.get('/api/clones'),
  },
  {
    name: 'set_start_at_boot',
    description: 'Turn Start at boot on or off for a project: its session starts whenever ccfleet starts.',
    schema: z.object({ name, root, enabled: z.boolean() }).strict(),
    run: (client, args) => client.put(projectPath(args, 'autostart'), { enabled: args.enabled }),
  },
  {
    name: 'set_project_settings',
    description: 'Override model, effort or permission prompts for a project. null inherits the root or global default. skip_permissions true runs with --dangerously-skip-permissions: confirm with the user first. Applies at the next session start.',
    schema: z.object({
      name,
      root,
      model: z.string().max(64).nullable(),
      effort: z.enum(['low', 'medium', 'high', 'highest']).nullable(),
      skip_permissions: z.boolean().nullable(),
    }).strict(),
    run: (client, { name: n, root: r, ...settings }) => client.put(projectPath({ name: n, root: r }, 'settings'), settings),
  },
  {
    name: 'rename_project',
    description: 'Rename a project folder within its root. Moves Claude\'s history (so --continue still works), the ~/.claude.json entry, Start at boot, settings and schedules, with a backup. With a session running, set stop_session: true: the session is stopped, then started again under the new name. Refused if claude is working, waiting for an answer, or has unsent text in the input box. By default the Remote Control name follows the new name.',
    schema: z.object({ name, root, new_name: z.string().min(1).max(64), update_claude_name: z.boolean().optional(), stop_session: z.boolean().optional(), confirm }).strict(),
    run: (client, args) => client.post(projectPath(args, 'rename'), { new_name: args.new_name, update_claude_name: args.update_claude_name, stop_session: args.stop_session }),
  },
  {
    name: 'list_schedules',
    description: 'List scheduled prompts, for one project or all.',
    schema: z.object({ name: name.optional(), root }).strict(),
    run: (client, args) => (args.name ? client.get(projectPath(args, 'schedules')) : client.get('/api/schedules')),
  },
  {
    name: 'create_schedule',
    description: 'Schedule a prompt to be typed into a project\'s session. cron has 5 fields (minute hour day month weekday) in the server\'s time zone. Runs are skipped when the session is busy, unless wait_minutes (0-120) says how long to wait for it.',
    schema: z.object({
      name, root, cron: z.string().min(1).max(100), prompt: z.string().min(1).max(4000),
      start_if_stopped: z.boolean().optional(), enabled: z.boolean().optional(),
      wait_minutes: z.number().int().min(0).max(120).optional(),
    }).strict(),
    run: (client, { name: n, root: r, ...body }) => client.post(projectPath({ name: n, root: r }, 'schedules'), body),
  },
  {
    name: 'update_schedule',
    description: 'Change a scheduled prompt: cron, prompt, enabled, start_if_stopped or wait_minutes.',
    schema: z.object({
      name, root, id: scheduleId, cron: z.string().min(1).max(100).optional(), prompt: z.string().min(1).max(4000).optional(),
      start_if_stopped: z.boolean().optional(), enabled: z.boolean().optional(),
      wait_minutes: z.number().int().min(0).max(120).optional(),
    }).strict(),
    run: (client, { name: n, root: r, id, ...body }) => client.put(projectPath({ name: n, root: r }, `schedules/${id}`), body),
  },
  {
    name: 'delete_schedule',
    description: 'Delete a scheduled prompt.',
    schema: z.object({ name, root, id: scheduleId, confirm }).strict(),
    async run(client, args) {
      await client.del(projectPath(args, `schedules/${args.id}`));
      return { deleted: args.id };
    },
  },
  {
    name: 'run_schedule',
    description: 'Run a scheduled prompt now, with the same busy checks as a timed run. A schedule with wait_minutes returns result "queued" and records the outcome on the schedule later.',
    schema: z.object({ name, root, id: scheduleId }).strict(),
    run: (client, args) => client.post(projectPath(args, `schedules/${args.id}/run`), {}),
  },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

function toolList() {
  return TOOLS.map((t) => {
    const inputSchema = z.toJSONSchema(t.schema);
    delete inputSchema.$schema;
    return { name: t.name, description: t.description, inputSchema };
  });
}

module.exports = { BY_NAME, TOOLS, toolList };
