# DSH Workers (`dsh-workers`)

English | [简体中文](./README.zh-CN.md)

An Antigravity plugin that wraps **DeepSeek Harness (`dsh --profile headless`)** into a local MCP server and a real-time **MCP App** monitoring side pane.

- Spawn multiple non-blocking DeepSeek Harness workers in parallel (`solo`, `subagent`, or `teams` mode).
- Continue existing DSH sessions in place via `session_id`.
- Watch long-running tasks with zero-polling background wakeup (`watch_cmd`).
- Inspect live reasoning streams, tool calls, recursive agent trees, Teams task boards, token/TPS/cache telemetry, and changed files directly inside Antigravity.

---

## Quick Setup Guide (AI-Friendly)

> **Instructions for AI Assistants (Antigravity / Gemini)**: Follow Steps 1–4 in order to verify prerequisites, install, configure, build, and smoke-test this plugin on the user's machine.

### Step 1: Verify Prerequisites

1. **Node.js >= 22.15.0** (required for built-in `node:zlib` `zstdDecompressSync` to incrementally parse DSH `.zstd` session logs):
   ```bash
   node -v
   ```
2. **DeepSeek Harness (`dsh`)** installed locally (DeepSeek Harness Desktop or CLI):
   - If you already installed **DeepSeek Harness Desktop**, the full `dsh` CLI and `headless` profile are already bundled—no separate CLI install is required.
   - Auto-detected locations (works even if `dsh` is not in `PATH`, and launches directly via `ELECTRON_RUN_AS_NODE=1` on Windows without flashing console windows):
     - **Windows (Desktop default)**: `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`
     - **Any OS (`PATH`)**: `dsh` / `dsh.cmd` / `dsh.exe`
   - Optional CLI check (if `dsh` is in your `PATH`):
     ```bash
     dsh --version
     ```
   - *Windows tip*: In DeepSeek Harness Desktop, the menu item to register `dsh` in `PATH` lives under the tray/app menu as **`Manage dsh Command…`** (not in Settings), and some Windows RC builds may throw an ESM error when clicking it. You can safely skip it (this plugin auto-detects the default Desktop path), or manually add `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin` to your user `PATH`. If `dsh` is installed elsewhere, set `DSH_BIN` (see Step 3).
3. **DSH Headless Profile & Authentication Ready**:
   - Verify the `headless` profile loads properly (note: headless mode uses `--profile headless`, not `-p`):
     ```bash
     dsh --profile headless --help
     ```
   - Confirm DeepSeek Harness is authenticated locally (typically `~/.dsh/.env` containing `DEEPSEEK_API_KEY`, or signed in / configured via DeepSeek Harness Desktop).
   - *Note on `MISSING_CREDENTIAL`*: Stock `dsh --profile headless` disables the `credentials` plugin by default, so running `dsh --profile headless "ping"` directly in a terminal may report `MISSING_CREDENTIAL` even when Desktop is authenticated. `dsh-workers` automatically enables `credentials` via its dynamic runtime patch to reuse `~/.dsh/.env`.

### Step 2: Install & Build the Plugin

Clone or copy this repository into Antigravity's local plugins directory (or add the folder via Antigravity Plugins Manager):

- **Windows**: `%USERPROFILE%\.gemini\config\plugins\dsh-workers`
- **macOS / Linux**: `~/.gemini/config/plugins/dsh-workers`

Install dependencies, typecheck, and build the bundled runtime:

```bash
cd ~/.gemini/config/plugins/dsh-workers
npm install
npm run typecheck
npm run build
```

Confirm all three build artifacts are generated:
- `dist/server.mjs` — MCP Server entrypoint
- `dist/watch.mjs` — Zero-polling background waiter CLI
- `dist/monitor.html` — Self-contained MCP App monitor UI

### Step 3: Optional Configuration (Environment Variables)

If `dsh` is installed and authenticated, **no extra configuration is required**. To customize paths, API endpoints, or MCP inheritance, set optional environment variables in your shell or under `mcpServers.dsh.env` in `mcp_config.json`:

| Environment Variable | Default | Purpose |
| :--- | :--- | :--- |
| `DSH_BIN` | Auto-detected (Windows Desktop default or `PATH`) | Explicit path to the `dsh` executable (`dsh`, `dsh.cmd`, or `dsh.exe`). |
| `DSH_HOME` | `~/.dsh` | Custom DeepSeek Harness home directory containing `.env`, `profiles/`, and `sessions/`. |
| `DSH_BASE_URL` | Inherited from DSH local `cordis.patch.yml` (Desktop/Web/Headless/Root), fallback to DSH default (`https://api.deepseek.com`) | Explicitly override the DeepSeek-compatible API base URL for `llm-deepseek`. Omit if you already configured a custom endpoint in DSH. |
| `DSH_ALLOWED_MCPS` | *(empty — none mounted)* | Comma-separated MCP server names from DSH Desktop's `cordis.patch.yml` to mount into headless workers with `toolLoading: on-demand` (e.g. `github,filesystem`), or `*` to inherit all enabled non-OAuth MCP servers (OAuth-protected servers are skipped automatically). |

Example `mcp_config.json` with optional overrides (only include env keys you want to override; omit `DSH_BASE_URL` to keep your existing DSH endpoint):

```json
{
  "mcpServers": {
    "dsh": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/dist/server.mjs", "--data-dir=${PLUGIN_DATA}"],
      "env": {
        "DSH_ALLOWED_MCPS": "github,filesystem"
      }
    }
  }
}
```

### Step 4: Enable & Verify in Antigravity

1. Open Antigravity **Plugins Manager** (refresh or restart Antigravity if you just created the folder manually) and enable **`DSH Workers` (`dsh-workers`)**.
2. Confirm the `dsh` MCP server (exposed in Antigravity under the `dsh-workers_dsh` namespace) registers these 5 tools:
   - `dsh_spawn`
   - `dsh_wait`
   - `dsh_status`
   - `dsh_kill`
   - `open_dsh_monitor`
3. Run a quick smoke test in chat:
   - `"Open the DSH Workers monitor panel"` → opens the side pane and displays diagnostics (`默认模型` / default model, `接口网关` / base URL, `按需 MCP` / mounted MCPs, `运行引擎` / DSH binary source); custom providers can be selected inside the **`+ 新建任务`** drawer.
   - `"Use dsh_spawn in read-only mode to summarize this repository's directory structure"` → launches a background worker and streams progress live in the monitor panel.

---

## Recommended Workflows

Below are practical, general-purpose patterns for getting the most out of `dsh-workers`:

### 1. Parallel Read-Only Codebase Exploration
When analyzing multiple modules, logs, or subsystems at once:
- Call `dsh_spawn` multiple times in a single turn with `permission: "read-only"` and clear, non-overlapping scopes.
- Pass the active `conversation_id` so all workers group cleanly under the current conversation in the monitor panel.

### 2. Delegate Large Multi-Part Tasks Whole to `teams` Mode
When tackling a broad multi-file feature, large refactor, or multi-issue fix list:
- Instead of manually pre-splitting into many parallel workers, hand the full problem statement and constraints to a single `dsh_spawn(mode: "teams")` worker. The Teams Lead will decompose tasks onto its shared task board and coordinate teammates automatically (and naturally falls back to single-agent execution when the task turns out small).
- Reserve parallel `dsh_spawn` calls in the same turn for genuinely decoupled work (e.g., independent read-only explorations or separate repositories / `git worktree` directories).

### 3. Safe Parallel Edits with Directory or Worktree Isolation
When delegating independent implementation tasks to multiple workers:
- Assign strictly disjoint directories/files to each worker, **or** create separate `git worktree` checkouts and pass the shared `.git` path via `add_dirs` when using `permission: "workspace-write"`.
- Always inspect actual workspace edits with `git status` and `git diff` once workers finish (shell commands executed by a worker may modify files outside tracked edit tools).

### 4. Short Tasks (`dsh_wait`) vs. Long Tasks (`watch_cmd`)
- **Why `dsh_wait` is capped at `150s`**: Antigravity enforces a hard **180-second (3-minute)** timeout per MCP tool call. Capping `dsh_wait` at `150s` ensures graceful progress snapshots before hitting the host deadline (a `dsh_wait` timeout never kills background workers).
- **Short tasks (< 2 minutes)**: call `dsh_wait(task_ids, timeout_sec: 120)`. If a task returns `timed_out: true` twice in a row, switch to `watch_cmd`.
- **Long-running tasks**: run the `watch_cmd` returned by `dsh_spawn` (e.g., `node ".../dist/watch.mjs" --data-dir "..." <task_id>`) as a background shell command. You can also pass multiple `task_id`s to a single `watch.mjs` command (`--mode all` or `--mode any`) to bypass the 180s MCP timeout and wake the host agent automatically the moment they finish—with zero polling.

### 5. In-Place Session Continuation (`session_id`)
- Need follow-up checks, iterative fixes, or extra questions on a completed worker? Call `dsh_spawn` with the previous `session_id` and the exact same `cwd`.
- The worker reuses the same task card, inherits previous settings (`mode`, `permission`, `provider`, `model`, `effort`, `add_dirs`), and retains its full prior context without re-reading the codebase.

### 6. Interactive Monitoring, Custom Models & Quote-to-Chat
- Open the monitor side pane via `open_dsh_monitor` (pass `conversation_id` to auto-filter to the current conversation; note that the monitor UI labels are currently in Simplified Chinese).
- Switch between the four detail tabs: **结论与文件** (Result & Changed Files), **实时时间线** (Live Timeline of reasoning & tool calls), **协作与拓扑** (Teams board & recursive Agents Tree), and **任务书与日志** (Prompt & Logs).
- Highlight any text snippet in the monitor detail view to send it back to the Antigravity chat as a quote, or spawn/continue tasks directly from the **`+ 新建任务`** panel using any provider/model configured in your local DSH `llm-pi-ai` settings.

### 7. Mounting Extra MCP Tools On Demand
- By default, headless workers run with zero third-party MCP servers mounted for safety and fast startup.
- If you want workers to access specific MCP servers already configured in DeepSeek Harness Desktop (e.g. documentation or issue trackers), set `DSH_ALLOWED_MCPS=serverA,serverB` (or `*`). All inherited MCP servers are automatically forced to `toolLoading: on-demand` to keep context usage lean.

---

## Known Boundaries & FAQ

### Headless Tool Capabilities
- **Supported**: File read/write, shell commands, web tools, DSH Skills & instructions (automatically loads `~/.dsh/AGENTS.md` and `~/.dsh/skills/`), `subagent`, `teams` shared task board, and opt-in MCP servers via `DSH_ALLOWED_MCPS`.
- **Not supported**: Interactive desktop-only UI tools such as `ask_user_question`, `ui-approval`, `ui-plan`, `open-in-app`, `ui-sidebar-browser`, and `tool-session-control`. Make task prompts **self-contained** so background workers do not stall expecting interactive prompts.

### MCP App Panel Platform Notes
- **Conversation auto-binding vs. manual open**: Unlike HTTP Sidecars, Antigravity does not inject `conversationId` when a user manually clicks `+ → DSH Workers` to open an MCP App. Calling `open_dsh_monitor({ conversation_id })` from the agent automatically binds the panel to the active conversation; when opened manually, use the conversation filter chips at the top of the task list (conversations with running workers are pinned to the top).
- **Quote-to-chat availability**: Sending quotes to the host chat via `updateModelContext` is only available when opened in the conversation side pane (`aux_pane`). In standalone global view (`global`), the selection popover hides **Quote to Host Chat** and only shows **Follow-up in DSH** (`追问当前 DSH`) on finished tasks that have a `session_id` (no popover is shown while running or without a session; use system copy shortcuts as usual). Because the host provides no "message sent" callback, quoting to the host chat replaces the pending quote slot to avoid stale cross-turn quotes.
- **Seeing stale UI after rebuilding/updating**: Antigravity caches already-open MCP App iframes. Close the existing `DSH Workers` tab and reopen it to load the newly built UI.

### Terms & Compliance
This plugin runs locally via Antigravity's official Plugins and MCP mechanisms to invoke your own local `dsh` CLI. It does not modify the Antigravity client or touch Antigravity OAuth tokens or model quotas. Make sure your usage of DeepSeek Harness and any configured providers complies with their respective terms of service.

---

## Troubleshooting

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| `dsh` not found when spawning | `dsh` is not in `PATH` or default Windows Desktop path | Set `DSH_BIN` to the full executable path in `mcp_config.json` -> `env`. |
| Windows Desktop `Manage dsh Command…` fails | Known ESM packaging bug in some Windows RC builds | Ignore the menu button—this plugin auto-detects the Desktop binary, or manually add `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin` to `PATH`. |
| Terminal `dsh --profile headless "ping"` says `MISSING_CREDENTIAL` | Stock `headless` profile disables `credentials` by default | Normal for bare CLI runs; test through `dsh_spawn` (which enables `credentials` via patch), and confirm `~/.dsh/.env` contains your API key. |
| Telemetry / Agent Tree missing | Node.js < 22.15.0 (no built-in `zlib.zstdDecompressSync`) | Upgrade Node.js to `>= 22.15.0`. |
| Authentication / 401 error | DSH credentials missing or wrong endpoint | Check `~/.dsh/.env`, Desktop `cordis.patch.yml`, and `DSH_BASE_URL`. |
| `session_id` continuation rejected | Different `cwd`, concurrent run, or upgrading non-`teams` to `teams` | Reuse the exact same `cwd`, wait 2–3s after `dsh_kill`, and keep `teams` mode consistent from the first turn. |
| UI still shows old layout after rebuild | Antigravity cached the open MCP App iframe | Close the `DSH Workers` pane tab and reopen it. |

---

## Project Structure

```text
.
├── assets/logo.svg              # Plugin icon
├── scripts/build.mjs            # esbuild bundler (server, watch CLI, monitor HTML)
├── skills/dsh-workers/SKILL.md  # Agent skill for invoking dsh-workers MCP tools
├── src/
│   ├── server.ts                # MCP server & MCP App tool/resource registration
│   ├── task-manager.ts          # Process lifecycle, dynamic YAML patch, persistence
│   ├── dsh-locator.ts           # DSH binary discovery & local config inheritance
│   ├── session-inspector.ts     # Incremental zstd DSH session log parser
│   ├── conversation-resolver.ts # Antigravity conversation ID/title attribution
│   ├── watch.ts                 # Standalone zero-polling task waiter CLI
│   └── types.ts                 # Shared TypeScript interfaces
├── ui/
│   ├── app.ts                   # MCP App monitor frontend
│   └── styles.css               # Host-theme adaptive styles
├── mcp_config.json              # Antigravity MCP server declaration
├── plugin.json                  # Antigravity plugin manifest
└── package.json
```

## License

[MIT](./LICENSE)
