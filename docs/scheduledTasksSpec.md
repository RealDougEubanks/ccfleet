# Specification: scheduled tasks on the project page

Status: work items 1 to 5 built, 2026-12-22. Item 6 belongs to the Guardian repo. Changes made while building are listed under [Changes from the proposal](#changes-from-the-proposal).

## Problem

Some projects run jobs that ccfleet knows nothing about. Guardian's morning check runs from launchd at 7:00 every day, but its project page says "Scheduled prompts: None". Doug wants every scheduled job to appear on the project's page.

ccfleet's own scheduled prompts don't fit these jobs. They type into a live Claude session, so a run is skipped when the session is busy, and Claude would be reading outside data in a session that can run commands.

## What Doug sees

A **Scheduled tasks** panel on the project page, above **Scheduled prompts**. Each row has:

- the task's name and one-line description
- its schedule and next run, or "Runs on demand" without a schedule
- the last run: time, duration, result and one-line summary
- a badge: **ok**, **needs review**, **failed**, **running** or **missed**

Badges use words as well as color. Failed and missed tasks sort first. With no tasks, the panel is hidden. On the project list, a project with a failed or missed task shows a **task failed** or **task missed** badge.

Version 1 is read-only. There is no Run now, Pause or Edit, because system jobs belong to root and ccfleet should not gain that power.

## How a task reports

Each task writes one JSON file to `<state dir>/tasks/<id>.json` when it is installed, when it starts and when it ends. On macOS the state dir is `~/Library/Application Support/ccfleet`; `CCFLEET_STATE_DIR` overrides it. ccfleet only reads these files.

A file works whether or not ccfleet is running, needs no credentials, and suits any scheduler or language. It stays outside the repo so a cloned repo cannot add tasks to the dashboard, the same reason `schedules.json` does.

```json
{
  "version": 1,
  "id": "guardian-morning",
  "project": "eubanet/Guardian",
  "name": "Morning briefing",
  "description": "Checks GitHub, private repo secrets and the seedbox",
  "scheduler": "launchd",
  "cron": "0 7 * * *",
  "grace_minutes": 30,
  "enabled": true,
  "last_run": {
    "started_at": "2026-12-21T12:00:00Z",
    "finished_at": "2026-12-21T12:00:52Z",
    "result": "review",
    "summary": "2 things to review"
  }
}
```

| Field | Rule |
|---|---|
| `version` | `1` |
| `id` | `^[a-z0-9][a-z0-9-]{0,63}$`, and equal to the file name without `.json` |
| `project` | A project key accepted by `isValidProjectKey` (`<root>/<name>`, or `<name>` in the default root) |
| `name` | 1 to 80 characters |
| `description` | Up to 200 characters. Required, but may be empty |
| `scheduler` | `launchd`, `cron`, `systemd` or `other` |
| `cron` | Five fields as in `lib/cron.js`, in the server's local time, or `null` for on demand |
| `grace_minutes` | 1 to 1440, default 30. How late a run may be before it counts as missed |
| `enabled` | `false` shows the task as paused and never as missed |
| `last_run` | `null` before the first run |
| `last_run.started_at` | ISO 8601 in UTC, ending in `Z` (`+00:00` is refused) |
| `last_run.finished_at` | The same format, not before `started_at`, or `null` while running |
| `last_run.result` | `ok`, `review` (it worked and found something) or `failed`. `null` exactly when `finished_at` is `null` |
| `last_run.summary` | Up to 200 characters, or `null`. Must not contain secrets, because the page shows it |

Every field is required except `grace_minutes`, and unknown fields are refused.

Writers create a temporary file in the same folder with mode `0600` and rename it into place, so ccfleet never reads half a file. The temporary name must not end in `.json`. The folder has mode `0700`. A job that can't write its file logs the error and carries on: reporting must never stop the job.

## Status

ccfleet works out the status on each read. The first match wins:

1. **paused:** `enabled` is false.
2. **running:** `finished_at` is null and the run started less than 6 hours ago.
3. **missed:** `cron` is set, and no run started at or after the latest due time that is at least `grace_minutes` ago. For a task that has never run, only due times after the file was last modified count.
4. **failed:** `finished_at` is null and the run is older than that, or `result` is `failed`.
5. **review**, **ok**, or **waiting** if it has never run.

Due times in the hour skipped by a daylight saving change don't count, as with scheduled prompts.

ccfleet runs on the same Mac as these jobs, so **missed** cannot reveal that the Mac itself is down. An outside monitor such as Uptime Kuma still has to cover that.

## API

- `GET /api/projects/:project_name/detail` adds `tasks`, an array for that project.
- `GET /api/tasks` returns `{ "tasks": [...], "invalid": [{ "file", "error_code" }] }` for every project.
- `GET /api/sessions`, `GET /api/projects` and `project` in the detail add `task_alert`: `failed`, `missed` or `null`.
- The MCP server gets a read-only `list_tasks`, and `get_project` includes `tasks`.

Each task is returned with its file's fields plus `status` and `next_run_at`.

## Untrusted content

Summaries can carry text from outside, such as repo names or server output.

- Validate every file with a strict zod schema. An invalid file is listed under `invalid` and never breaks the page.
- Read regular files only, without following symlinks, at most 16 KB each and 100 files. When the limit is passed, the first file left out is listed as `TASK_LIMIT_REACHED`.
- Run `name`, `description` and `summary` through `cleanDisplayText`, and render with `textContent`.
- The panel has no links or buttons built from file contents.

## Project changes

- **Renamed:** the file still names the old project, and the job would write the old name again. `GET /api/tasks` marks such tasks `"project_found": false`, and the front page lists them under **Tasks without a project**, so they stay visible. The rename dialog warns when a project has tasks.
- **Deleted:** the task moves to the same list until its file is removed.

## Error codes

`TASK_FILE_INVALID`, `TASK_FILE_TOO_LARGE`, `TASK_FILE_UNREADABLE`, `TASK_ID_MISMATCH`, `TASK_LIMIT_REACHED`

## Work

1. `lib/tasks.js` (read, validate, status) and `previousRun` in `lib/cron.js`.
2. API fields and `GET /api/tasks`.
3. The panel, the list badge and **Tasks without a project**.
4. MCP `list_tasks`.
5. `docs/spec.md`, `docs/mcp.md`, `README.md` and the changelog.
6. In the Guardian repo: write the file from `guardian/morning.py`.

## Done when

- Guardian's morning briefing appears on its page with the right next run and last result.
- Stopping the job makes it show **missed** 30 minutes after the next due time.
- A corrupt, oversized or symlinked file is listed as invalid and the page still loads.
- HTML in a summary shows as plain text.
- Unit tests cover each status, each field limit, a daylight saving change and the 100-file limit.

## Changes from the proposal

- **Running comes before missed.** A long run that is still going when the next one comes due would otherwise show as missed.
- **Missed looks at the latest due time whose grace is over**, not at the latest due time. A task that runs every 15 minutes with 30 minutes of grace could otherwise never be missed.
- `summary` may be `null`, and `finished_at` and `result` must be set or `null` together.
- The dashboard page did not exist when this was proposed. Its Machine Health card gets a **Scheduled Tasks** row that names failed and missed tasks. **Tasks Without a Project** and unusable files are on the Projects page.

## Later

- Recent run history and a log viewer
- Run now, if a safe way to start system jobs is found
- Tasks from peer hosts
