# DSH Workers (`dsh-workers`)

[English](./README.md) | 简体中文

将 **DeepSeek Harness (`dsh --profile headless`)** 封装为 Antigravity 本地 MCP 服务与原生主题融合的 **MCP App** 实时监控面板。

- 非阻塞并行启动多个 DeepSeek Harness 后台 Worker（支持 `solo` / `subagent` / `teams` 模式）。
- 支持透传 `session_id` 原地续跑同一会话与任务卡片，自动继承历史上下文与配置。
- 支持通过 `watch_cmd` 实现长任务零轮询自动唤醒。
- 在 Antigravity 侧边栏内实时查看思考流、工具调用、Agents 递归拓扑树、Teams 共享任务板、Token/TPS/缓存命中率遥测与改动文件列表。

---

## 快速安装与配置指南（AI 友好）

> **给 AI 助手（Antigravity / Gemini）的执行指引**：可按以下 4 个步骤依次检查前置依赖、安装构建、按需配置并完成冒烟验证。

### 步骤 1：检查前置依赖

1. **Node.js >= 22.15.0**（使用内置 `node:zlib` 的 `zstdDecompressSync` 增量解析 DSH `.zstd` 会话日志）：
   ```bash
   node -v
   ```
2. **已安装 DeepSeek Harness（`dsh`）**（Desktop 版或 CLI 版均可）：
   - 如果本机已安装 **DeepSeek Harness Desktop**，它已经内置完整的 `dsh` CLI 与 `headless` profile，无需额外重装 CLI。
   - 插件自动探测路径（即使未加入 `PATH` 也可直接运行；Windows 下通过 `ELECTRON_RUN_AS_NODE=1` 直启，无黑框闪烁）：
     - **Windows（Desktop 默认路径）**：`%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`
     - **全平台（`PATH`）**：`dsh` / `dsh.cmd` / `dsh.exe`
   - 可选终端验证（若 `dsh` 已加入 `PATH`）：
     ```bash
     dsh --version
     ```
   - *Windows 提示*：DSH Desktop 添加命令行的入口在托盘/应用菜单的 **`Manage dsh Command…`**（不在设置页里），且部分 Windows RC 版点击该按钮可能报 ESM 错。可直接忽略（本插件会自动探测 Desktop 默认路径），或手动将 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin` 加入用户 `PATH`。若装在其他目录，请配置 `DSH_BIN`（见步骤 3）。
3. **确认 DSH Headless Profile 与本地凭据就绪**：
   - 验证 `headless` profile 可正常加载（注意无头模式参数是 `--profile headless`，而非 `-p`）：
     ```bash
     dsh --profile headless --help
     ```
   - 确保 DeepSeek Harness 本身已具备可用凭据（通常位于 `~/.dsh/.env` 的 `DEEPSEEK_API_KEY`，或已在 DeepSeek Harness Desktop 中登录/配置）。
   - *关于终端裸测报 `MISSING_CREDENTIAL` 的说明*：DSH 原生 `headless` profile 默认禁用了 `credentials` 插件，因此直接在终端裸跑 `dsh --profile headless "ping"` 可能会报 `MISSING_CREDENTIAL`；而 `dsh-workers` 在运行时会通过动态 patch 自动开启 `credentials` 复用 `~/.dsh/.env`，属于正常差异。

### 步骤 2：安装插件并执行构建

将本仓库克隆或复制到 Antigravity 的本地插件目录（或通过 Antigravity Plugins Manager 添加本地插件目录）：

- **Windows**：`%USERPROFILE%\.gemini\config\plugins\dsh-workers`
- **macOS / Linux**：`~/.gemini/config/plugins/dsh-workers`

在插件目录内安装依赖、类型检查并构建打包产物：

```bash
cd ~/.gemini/config/plugins/dsh-workers
npm install
npm run typecheck
npm run build
```

确认以下 3 个构建产物已生成：
- `dist/server.mjs` — MCP Server 运行入口
- `dist/watch.mjs` — 零轮询后台等待脚本
- `dist/monitor.html` — 单文件自包含 MCP App 监控界面

### 步骤 3：可选配置（环境变量）

若本机 `dsh` 已安装且鉴权正常，**默认零配置即可开箱使用**。如需覆盖路径、自定义网关或按需继承外部 MCP，可在系统环境变量或 `mcp_config.json` 的 `mcpServers.dsh.env` 中按需设置：

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DSH_BIN` | 自动探测（Windows Desktop 默认路径或 `PATH`） | 显式指定 `dsh` 可执行文件绝对路径（`dsh` / `dsh.cmd` / `dsh.exe`）。 |
| `DSH_HOME` | `~/.dsh` | 自定义 DeepSeek Harness 数据目录（包含 `.env`、`profiles/` 与 `sessions/`）。 |
| `DSH_BASE_URL` | 自动继承本地 DSH `cordis.patch.yml`（Desktop/Web/Headless/Root），未显式配置时沿用 DSH 默认网关（`https://api.deepseek.com`） | 显式覆写 `llm-deepseek` 的接口网关地址；若已在 DSH 中配好网关请省略此项。 |
| `DSH_ALLOWED_MCPS` | *（空，默认不挂载任何外部 MCP）* | 允许从 DSH Desktop 的 `cordis.patch.yml` 按需继承给 headless Worker 的 MCP 名称列表（逗号分隔，如 `github,filesystem`），填 `*` 表示继承全部已启用且非 OAuth 的 MCP（启用 OAuth 的 MCP 会自动跳过）；所有继承项均自动启用 `toolLoading: on-demand`。 |

带自定义环境变量的 `mcp_config.json` 示例（仅填入需要覆盖的变量；不覆盖网关时省略 `DSH_BASE_URL`）：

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

### 步骤 4：在 Antigravity 中启用并验证

1. 打开 Antigravity **Plugins Manager**（若是首次手动放入本地目录，可刷新插件列表或重启 Antigravity），确认已启用 **`DSH Workers` (`dsh-workers`)**。
2. 确认 `dsh` MCP 服务（在 Antigravity 中的工具命名空间为 `dsh-workers_dsh`）已暴露以下 5 个工具：
   - `dsh_spawn`
   - `dsh_wait`
   - `dsh_status`
   - `dsh_kill`
   - `open_dsh_monitor`
3. 在对话中进行快速验证：
   - 发送“打开 DSH Workers 监控面板”→ 触发 `open_dsh_monitor`，在欢迎页诊断栏核对 `默认模型`、`接口网关`、`按需 MCP` 与 `运行引擎`；如需切换自定义供应商/模型，点击 **`+ 新建任务`** 即可在抽屉中查看与选择。
   - 发送“用 `dsh_spawn`（只读模式）梳理当前仓库的目录结构”→ 启动后台 Worker 并在监控面板实时观察进度。

---

## 推荐使用方式

以下为通用、与具体项目解耦的常见高效用法：

### 1. 并行多模块只读调研
当需要同时梳理多个目录、模块或日志时：
- 在同一轮并发调用多个 `dsh_spawn`，将 `permission` 设为 `"read-only"` 并划分互不重叠的调研范围。
- 传入当前对话的 `conversation_id`，监控面板会自动按当前对话分组归类，互不干扰。

### 2. 较大/多问题任务整包交给 `teams` 自主拆解
当面对多文件开发、较大重构或批量问题修复清单时：
- 不必由主模型提前硬拆成很多并发小任务，可直接把完整任务目标与约束整包交给单个 `dsh_spawn(mode: "teams")`，由 Teams Lead 自主建共享任务板并调度队友协作完成（如果任务量实际较小，DSH 也会自然降级为单兵执行）。
- 仅当多个任务天然物理隔离且完全无耦合（例如多路独立只读调研、或分属不同仓库 / `git worktree`）时，再同轮并发多个 `dsh_spawn`。

### 3. 并行修改代码时的隔离实践
当把多个独立编码子任务交给多个 Worker 并行修改时：
- 为各 Worker 划分严格互斥的文件/目录边界，或使用独立的 `git worktree` 配合 `permission: "workspace-write"`（必要时通过 `add_dirs` 授权共享 `.git` 目录）。
- Worker 完成后，建议由主对话统一执行 `git status` / `git diff` 核验真实改动（Shell 命令副作用可能修改未经过编辑工具的文件）。

### 4. 短任务用 `dsh_wait`，长任务用 `watch_cmd` 零轮询唤醒
- **为何 `dsh_wait` 上限为 `150s`**：Antigravity 宿主对单次 MCP 工具调用有 **3 分钟（180 秒）硬超时**，将 `dsh_wait` 收口在 `150s` 可确保在撞红线前优雅返回进度快照（等待超时绝不会终止后台 Worker）。
- **短任务（约 2 分钟内）**：直接调用 `dsh_wait(task_ids, timeout_sec: 120)`；若连续两次返回 `timed_out: true`，建议切换为 `watch_cmd`。
- **中长任务**：将 `dsh_spawn` 返回的 `watch_cmd`（`node ".../dist/watch.mjs" --data-dir "..." <task_id>`）放进后台命令行执行，也支持把多个 `task_id` 合并进一条 `watch.mjs` 命令（`--mode all` 或 `--mode any`），彻底绕开 180 秒 MCP 超时限制，任务结束瞬间自动唤醒主会话、零轮询空转。

### 5. 原地续跑会话（`session_id`）
- 任务完成后如需继续追问、补充验证或迭代修复，调用 `dsh_spawn` 时传入前序任务的 `session_id` 并保持完全相同的 `cwd`。
- 服务端会原地沿用原任务卡片与原配置（未传字段自动继承），Worker 保留全部前序上下文，避免重复扫描代码库。

### 6. 侧边栏实时监控、划词引用与自由选模
- 通过 `open_dsh_monitor` 打开侧边栏（传入 `conversation_id` 自动绑定当前对话），可在 **结论与文件 / 实时时间线 / 协作与拓扑 / 任务书与日志** 四个标签页之间切换，并在 **协作与拓扑** 中点击 **Agents 拓扑树** 查看下级子代理或 Teams 队友详情。
- 在监控详情区域划选任意文本即可弹出浮条一键引用回传主对话；也可以直接点击 **`+ 新建任务`** 新建任务或追问，并选用本地 DSH `llm-pi-ai` 中已配置的自定义供应商与模型。

### 7. 按需扩展外部 MCP 工具
- 出于安全与启动速度考虑，默认不向 headless Worker 注入任何第三方 MCP。
- 若希望 Worker 也能按需调用你在 DSH Desktop 中已配置的特定 MCP（如代码仓库、文档库或工单系统），只需配置 `DSH_ALLOWED_MCPS=serverA,serverB`（或 `*`），挂载后均自动强制 `toolLoading: on-demand`，不会撑大初始上下文。

---

## 已知边界与 FAQ

### Headless 模式支持 / 不支持的工具
- **支持**：文件读写、终端命令、联网工具、DSH Skills 与指令（自动读取 `~/.dsh/AGENTS.md` 与 `~/.dsh/skills/`）、`subagent`、`teams` 共享任务板以及按 `DSH_ALLOWED_MCPS` 挂载的外部 MCP。
- **不支持**：纯桌面交互类工具，包括 `ask_user_question`、`ui-approval`、`ui-plan`、`open-in-app`、`ui-sidebar-browser`、`tool-session-control`。因此派发给后台 Worker 的任务书应尽量**信息自包含**，不要依赖中途弹窗向用户提问。

### MCP App 监控面板的平台边界
- **为何手动点 `+ → DSH Workers` 不会自动识别当前对话**：与 HTTP Sidecar 不同，Antigravity 宿主不会给手动打开的 MCP App 注入 `conversationId`。通过 AI 调用 `open_dsh_monitor({ conversation_id })` 拉起时会自动锁定当前对话；手动打开时，直接在任务列表顶部点击「对话」筛选芯片切换即可（有运行中任务的对话自动置顶）。
- **划词引用（Quote）的适用范围**：「引用到主对话」（`updateModelContext`）仅在对话右侧辅助面板（`aux_pane`）生效；若以独立全局视图（`global`）打开，浮条会隐藏「引用到主对话」，仅在已结束且具备 `session_id` 的任务上显示 **「追问当前 DSH」**（运行中或无会话时不弹出浮条，可直接使用系统快捷键复制）。因宿主暂无“消息已发送”回调，引用到主对话采用单条替换策略以避免旧引用跨轮残留。
- **更新重编译后仍看到旧界面**：Antigravity 会缓存已打开的 MCP App iframe，关掉旧 `DSH Workers` 标签再重新打开即可加载新版本。

### 合规性说明
本插件仅通过 Antigravity 官方 Plugins / MCP 机制在本地调用用户自行安装的 `dsh` CLI，不修改 Antigravity 客户端，也不触碰其 OAuth 凭证或额度接口。使用 DeepSeek Harness 及所配置模型服务时请遵守对应服务商的使用条款。

---

## 常见问题排查

| 现象 | 常见原因 | 解决方法 |
| :--- | :--- | :--- |
| 启动提示找不到 `dsh` | `dsh` 未加入 `PATH` 且不在默认安装目录 | 在 `mcp_config.json` 的 `env` 中设置 `DSH_BIN` 为绝对路径。 |
| Windows Desktop 点击 `Manage dsh Command…` 报错 | 部分 Windows RC 版已知打包 ESM 问题 | 可直接忽略（插件会自动探测 Desktop 默认路径），或手动将 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin` 加入用户 `PATH`。 |
| 终端裸跑 `dsh --profile headless "ping"` 报 `MISSING_CREDENTIAL` | 原生 `headless` profile 默认关闭了 `credentials` 插件 | 属正常现象；通过 `dsh_spawn` 运行时插件会自动开启 `credentials`，请确认 `~/.dsh/.env` 已配置 API Key。 |
| 面板缺少遥测或 Agents 拓扑树 | Node.js 版本低于 `22.15.0`（缺少内置 `zstdDecompressSync`） | 升级 Node.js 至 `>= 22.15.0`。 |
| 鉴权失败 / 401 报错 | DSH 凭据缺失或网关地址不匹配 | 核对 `~/.dsh/.env`、桌面端 `cordis.patch.yml` 与 `DSH_BASE_URL`。 |
| 传入 `session_id` 续跑被拒绝 | `cwd` 不一致、同会话仍在运行、或试图把非 `teams` 会话升级为 `teams` | 保持完全一致的 `cwd`，`dsh_kill` 后等待 2–3 秒再续跑，如需 `teams` 需在首轮指定。 |
| 重编译后监控面板仍显示旧界面 | Antigravity 缓存了已打开的 MCP App iframe | 关闭现有 `DSH Workers` 标签页后重新打开。 |

---

## 目录结构

```text
.
├── assets/logo.svg              # 插件图标
├── scripts/build.mjs            # esbuild 打包脚本（MCP 服务、watch CLI、监控页 HTML）
├── skills/dsh-workers/SKILL.md  # Agent 调用 dsh-workers MCP 工具的通用 Skill
├── src/
│   ├── server.ts                # MCP 服务与 MCP App 工具/资源注册
│   ├── task-manager.ts          # 子进程生命周期、动态 YAML Patch 与原子持久化
│   ├── dsh-locator.ts           # DSH 二进制探测与本地配置继承
│   ├── session-inspector.ts     # 增量解析 zstd DSH 会话日志
│   ├── conversation-resolver.ts # Antigravity 对话 ID/标题归属解析
│   ├── watch.ts                 # 独立零轮询后台任务等待脚本
│   └── types.ts                 # 共享 TypeScript 类型定义
├── ui/
│   ├── app.ts                   # MCP App 监控面板前端
│   └── styles.css               # 原生主题自适应样式
├── mcp_config.json              # Antigravity MCP 服务声明
├── plugin.json                  # Antigravity 插件清单
└── package.json
```

## 开源协议

[MIT](./LICENSE)
