---
name: dsh-workers
description: >-
  Use the `dsh-workers` MCP server (`dsh_spawn`, `dsh_wait`, `dsh_status`, `dsh_kill`, `open_dsh_monitor`)
  to run DeepSeek Harness (`dsh --profile headless`) background workers and open the live monitor panel.
  Activate when the user asks to run tasks with DSH / DeepSeek Harness workers, parallelize work via `dsh_spawn`,
  or open the DSH Workers monitor panel.
---

# DSH Workers MCP Reference

This skill documents the tools and runtime constraints for the `dsh-workers` MCP server.

## Tools Overview

| Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| **`open_dsh_monitor`** | Open the `DSH Workers` live monitor panel | Optional `conversation_id`, `cwd`, `selected_task_id`. Passing the current `conversation_id` binds the panel to the active conversation. |
| **`dsh_spawn`** | Non-blocking launch of a `dsh --profile headless` worker; returns `task_id`, `session_id`, and `watch_cmd` | Required: `task`, `cwd` (absolute path). Optional: `title`, `mode` (`solo` \| `subagent` \| `teams`, default `solo`), `permission` (`read-only` \| `workspace-write` \| `danger-full-access`, default `danger-full-access`), `effort` (`off` \| `low` \| `medium` \| `high` \| `xhigh` \| `max`, default `high`), `provider`, `model`, `session_id` (continue in place), `conversation_id`, `add_dirs`, `timeout_sec` (default `0`, no hard timeout). |
| **`dsh_wait`** | Block and wait for one or more short-running tasks | `task_ids`, `wait_mode` (`all` \| `any`), `timeout_sec` (default `120`, max `150`). Timeout never kills running workers. |
| **`dsh_status`** | Non-blocking status/telemetry check or paginated result reader | Specify `task_id` (+ optional `result_offset` / `result_limit`) for one task, or omit `task_id` (+ optional `conversation_id` / `cwd` / `limit`) to list recent tasks. |
| **`dsh_kill`** | Terminate one or more running workers and their process trees | `task_ids`. |

## Waiting & Output Retrieval

- **Short tasks**: call `dsh_wait` (max `150s` per call).
- **Long-running tasks**: execute the `watch_cmd` returned by `dsh_spawn` as a background shell command so the host session is woken up automatically when tasks finish without polling loops.
- **Large outputs**: when `result_truncated: true`, paginate via `dsh_status(task_id, result_offset, result_limit)` or read `result_file` directly.

## Runtime Constraints

- **In-place session continuation (`session_id`)**:
  - Must pass the exact same `cwd` as the original task.
  - Do not run multiple tasks concurrently on the same `session_id`; after `dsh_kill`, wait 2–3 seconds for the session lock to release.
  - Cannot upgrade an existing `solo`/`subagent` session into `teams` mode.
  - Unspecified parameters (`mode`, `permission`, `provider`, `model`, `effort`, `add_dirs`) are inherited automatically from the original task.
- **Parallel write safety**:
  - Use `permission: "read-only"` for analysis, exploration, or review tasks that should not edit files.
  - When multiple workers edit files concurrently, isolate their file/directory scopes or use separate `git worktree` directories, and verify actual changes with `git status` / `git diff` after completion.
