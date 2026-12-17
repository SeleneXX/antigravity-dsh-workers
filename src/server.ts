import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { normalizeConversationId, resolveConversationTitle } from "./conversation-resolver.js";
import { TaskManager } from "./task-manager.js";
import type { AgentTreeNode, TaskDetail, TaskSummary, TimelineItem } from "./types.js";

const APP_URI = "ui://dsh-workers/monitor-v12.html";
const SERVER_VERSION = "0.5.0";
const MAX_SINGLE_WAIT_RESULT_CHARS = 12_000;
const MAX_TOTAL_WAIT_RESULT_CHARS = 36_000;
const MAX_WAIT_PAYLOAD_BYTES = 256 * 1024;
const MAX_WAIT_CHANGED_FILES = 50;
const MAX_STATUS_CHANGED_FILES = 100;
const MAX_PATH_CHARS = 260;
const MAX_UI_DETAIL_BYTES = 600 * 1024;
const MAX_UI_PROMPT_CHARS = 24_000;
const MAX_UI_RESULT_CHARS = 64_000;
const MAX_UI_ERROR_CHARS = 4_000;
const MAX_UI_STDERR_CHARS = 4_000;
const MAX_UI_TIMELINE_ITEMS = 120;
const MAX_UI_TIMELINE_TEXT_CHARS = 2_000;
const MAX_UI_CHANGED_FILES = 200;
const MAX_UI_TEAM_TASKS = 100;
const MAX_UI_AGENT_NODES = 40;
const MAX_UI_NODE_EVENTS = 10;
const MAX_SUMMARY_FILES_PREVIEW = 12;

function parseDataDir(): string {
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg.startsWith("--data-dir=")) {
      return resolve(arg.slice("--data-dir=".length));
    }
    if (arg === "--data-dir" && process.argv[i + 1]) {
      return resolve(process.argv[i + 1]);
    }
  }
  return resolve(homedir(), ".gemini", "antigravity", "plugin-data", "dsh-workers");
}

function readMonitorHtml(): string {
  const envHtml = process.env.DSH_WORKERS_APP_HTML?.trim();
  if (envHtml && existsSync(envHtml)) {
    return readFileSync(envHtml, "utf8");
  }
  const serverDir = dirname(fileURLToPath(import.meta.url));
  const bundled = join(serverDir, "monitor.html");
  if (existsSync(bundled)) {
    return readFileSync(bundled, "utf8");
  }
  return "<!doctype html><html><body><p>DSH Workers UI bundle missing. Run npm run build.</p></body></html>";
}

function compactSummaryForUi(t: TaskSummary): TaskSummary {
  return {
    ...t,
    changedFiles: t.changedFiles.slice(0, MAX_SUMMARY_FILES_PREVIEW),
    changedFilesTotal: t.changedFilesTotal ?? t.changedFiles.length,
    resultPreview: t.resultPreview ? t.resultPreview.slice(0, 300) : undefined,
  };
}

function trimTimelineItems(
  items: TimelineItem[],
  maxCount: number,
  maxTextChars: number,
  maxPreviewChars: number,
): { items: TimelineItem[]; truncated: boolean } {
  let truncated = items.length > maxCount;
  const sliced = truncated ? items.slice(items.length - maxCount) : items;
  const out = sliced.map((item) => {
    let text = item.text;
    let inputPreview = item.inputPreview;
    let resultPreview = item.resultPreview;
    if (text && text.length > maxTextChars) {
      text = `${text.slice(0, maxTextChars)}…`;
      truncated = true;
    }
    if (inputPreview && inputPreview.length > maxPreviewChars) {
      inputPreview = `${inputPreview.slice(0, maxPreviewChars)}…`;
      truncated = true;
    }
    if (resultPreview && resultPreview.length > maxPreviewChars) {
      resultPreview = `${resultPreview.slice(0, maxPreviewChars)}…`;
      truncated = true;
    }
    return { ...item, text, inputPreview, resultPreview };
  });
  return { items: out, truncated };
}

function clipText(val: string | undefined, maxLen: number): { value: string | undefined; cut: boolean } {
  if (!val || val.length <= maxLen) return { value: val, cut: false };
  return { value: `${val.slice(0, maxLen)}…`, cut: true };
}

function sanitizeTeamTasks(
  tasks: TaskDetail["teamTasks"],
  maxItems: number,
  maxSubjectChars: number,
): { tasks: TaskDetail["teamTasks"]; truncated: boolean } {
  let truncated = tasks.length > maxItems;
  const sliced = truncated ? tasks.slice(0, maxItems) : tasks;
  const out = sliced.map((t) => {
    const subj = clipText(t.subject, maxSubjectChars);
    const owner = clipText(t.owner, 80);
    if (subj.cut || owner.cut) truncated = true;
    let blockedBy = t.blockedBy;
    if (blockedBy) {
      if (blockedBy.length > 10) truncated = true;
      blockedBy = blockedBy.slice(0, 10).map((b) => {
        const c = clipText(b, 64);
        if (c.cut) truncated = true;
        return c.value ?? "";
      });
    }
    return {
      ...t,
      id: t.id.slice(0, 64),
      subject: subj.value ?? t.id,
      status: t.status.slice(0, 32),
      owner: owner.value,
      ownerId: t.ownerId?.slice(0, 80),
      blockedBy,
    };
  });
  return { tasks: out, truncated };
}

function sanitizeSubagents(
  subs: TaskDetail["subagents"],
  maxItems: number,
  maxDescChars: number,
): { subagents: TaskDetail["subagents"]; truncated: boolean } {
  let truncated = subs.length > maxItems;
  const sliced = truncated ? subs.slice(0, maxItems) : subs;
  const out = sliced.map((s) => {
    const name = clipText(s.name, 80);
    const desc = clipText(s.description, maxDescChars);
    if (name.cut || desc.cut) truncated = true;
    return {
      ...s,
      name: name.value ?? s.name,
      description: desc.value,
      callId: s.callId.slice(0, 80),
    };
  });
  return { subagents: out, truncated };
}

function trimAgentTree(
  nodes: AgentTreeNode[],
  maxNodes: number,
  maxEventsPerNode: number,
): { nodes: AgentTreeNode[]; truncated: boolean } {
  let truncated = nodes.length > maxNodes;
  const sliced = truncated ? nodes.slice(0, maxNodes) : nodes;
  const out = sliced.map((n) => {
    const evs = n.recentEvents ?? [];
    if (evs.length > maxEventsPerNode) truncated = true;
    const name = clipText(n.name, 80);
    const label = clipText(n.label, 160);
    const lastAct = clipText(n.lastActivity, 160);
    if (name.cut || label.cut || lastAct.cut) truncated = true;
    return {
      ...n,
      name: name.value ?? n.name,
      label: label.value,
      lastActivity: lastAct.value ?? "",
      recentEvents: evs.slice(-maxEventsPerNode).map((e) => ({
        ...e,
        title: e.title.length > 80 ? `${e.title.slice(0, 80)}…` : e.title,
        detail: e.detail && e.detail.length > 160 ? `${e.detail.slice(0, 160)}…` : e.detail,
      })),
    };
  });
  return { nodes: out, truncated };
}

/**
 * 压缩发往 MCP App 面板的详情载荷，并按 UTF-8 真实字节数严格守住 <= 600 KiB 硬上限（远低于 1 MiB 协议限制）。
 */
export function compactDetailForUi(detail: TaskDetail): TaskDetail {
  let truncated = false;

  const titleClip = clipText(detail.title, 120);
  if (titleClip.cut) truncated = true;

  let prompt = detail.prompt;
  if (prompt.length > MAX_UI_PROMPT_CHARS) {
    prompt = `${prompt.slice(0, MAX_UI_PROMPT_CHARS)}\n\n[任务书过长，仅展示前 ${MAX_UI_PROMPT_CHARS} 字]`;
    truncated = true;
  }

  let promptHistory = detail.promptHistory?.slice(-12).map((p) => {
    if (p.prompt.length > 8_000) {
      truncated = true;
      return { ...p, prompt: `${p.prompt.slice(0, 8_000)}…` };
    }
    return p;
  });
  if (detail.promptHistory && detail.promptHistory.length > 12) truncated = true;

  let result = detail.result;
  if (result.length > MAX_UI_RESULT_CHARS) {
    result = `${result.slice(0, MAX_UI_RESULT_CHARS)}\n\n[结果过长，仅展示前 ${MAX_UI_RESULT_CHARS} 字${detail.resultFile ? `，完整内容见 ${detail.resultFile}` : ""}]`;
    truncated = true;
  }

  let error = detail.error;
  if (error && error.length > MAX_UI_ERROR_CHARS) {
    error = `${error.slice(0, MAX_UI_ERROR_CHARS)}…`;
    truncated = true;
  }

  let stderrTail = detail.stderrTail;
  if (stderrTail.length > MAX_UI_STDERR_CHARS) {
    stderrTail = stderrTail.slice(stderrTail.length - MAX_UI_STDERR_CHARS);
    truncated = true;
  }

  const changedFilesTotal = detail.changedFiles.length;
  let changedFiles = detail.changedFiles.slice(0, MAX_UI_CHANGED_FILES).map((p) => {
    const c = clipText(p, MAX_PATH_CHARS);
    if (c.cut) truncated = true;
    return c.value ?? p;
  });
  if (detail.changedFiles.length > MAX_UI_CHANGED_FILES) truncated = true;

  const tt1 = sanitizeTeamTasks(detail.teamTasks, MAX_UI_TEAM_TASKS, 240);
  if (tt1.truncated) truncated = true;

  const sub1 = sanitizeSubagents(detail.subagents, MAX_UI_AGENT_NODES, 240);
  if (sub1.truncated) truncated = true;

  const tl1 = trimTimelineItems(detail.timeline, MAX_UI_TIMELINE_ITEMS, MAX_UI_TIMELINE_TEXT_CHARS, 600);
  if (tl1.truncated) truncated = true;

  const tree1 = trimAgentTree(detail.agentTree ?? [], MAX_UI_AGENT_NODES, MAX_UI_NODE_EVENTS);
  if (tree1.truncated) truncated = true;

  let out: TaskDetail = {
    ...detail,
    title: titleClip.value ?? detail.title,
    cwd: detail.cwd.slice(0, 500),
    lastActivity: detail.lastActivity.slice(0, 200),
    resultPreview: detail.resultPreview?.slice(0, 300),
    error,
    prompt,
    promptHistory,
    result,
    stderrTail,
    changedFiles,
    changedFilesTotal,
    teamTasks: tt1.tasks,
    subagents: sub1.subagents,
    timeline: tl1.items,
    agentTree: tree1.nodes,
    detailTruncated: truncated || undefined,
  };

  // UTF-8 真实字节数多级兜底收缩，数学上确保绝不突破 MAX_UI_DETAIL_BYTES (600 KiB)
  const shrinkStages: Array<() => void> = [
    () => {
      out = {
        ...out,
        timeline: trimTimelineItems(out.timeline, 60, 800, 300).items,
        agentTree: trimAgentTree(out.agentTree, MAX_UI_AGENT_NODES, 5).nodes,
        teamTasks: sanitizeTeamTasks(out.teamTasks, 60, 140).tasks,
        subagents: sanitizeSubagents(out.subagents, 24, 140).subagents,
        detailTruncated: true,
      };
    },
    () => {
      out = {
        ...out,
        prompt: out.prompt.length > 8_000 ? `${out.prompt.slice(0, 8_000)}\n[已截断]` : out.prompt,
        promptHistory: out.promptHistory?.slice(-4).map((p) => ({
          ...p,
          prompt: p.prompt.length > 2_000 ? `${p.prompt.slice(0, 2_000)}…` : p.prompt,
        })),
        result:
          out.result.length > 24_000
            ? `${out.result.slice(0, 24_000)}\n\n[载荷超限已截断${detail.resultFile ? `，完整内容见 ${detail.resultFile}` : ""}]`
            : out.result,
        timeline: trimTimelineItems(out.timeline, 25, 300, 160).items,
        agentTree: trimAgentTree(out.agentTree, 24, 2).nodes,
        teamTasks: sanitizeTeamTasks(out.teamTasks, 30, 100).tasks,
        subagents: sanitizeSubagents(out.subagents, 16, 100).subagents,
        changedFiles: out.changedFiles.slice(0, 80),
        detailTruncated: true,
      };
    },
    () => {
      out = {
        ...out,
        prompt: out.prompt.slice(0, 2_000),
        promptHistory: undefined,
        result: `${out.result.slice(0, 12_000)}\n\n[载荷超限已截断]`,
        error: out.error?.slice(0, 1_000),
        timeline: out.timeline.slice(-10).map((i) => ({
          ...i,
          text: i.text?.slice(0, 160),
          inputPreview: undefined,
          resultPreview: undefined,
        })),
        agentTree: out.agentTree.slice(0, 16).map((n) => ({
          ...n,
          label: n.label?.slice(0, 80),
          lastActivity: n.lastActivity.slice(0, 80),
          recentEvents: [],
        })),
        teamTasks: sanitizeTeamTasks(out.teamTasks, 20, 80).tasks,
        subagents: [],
        changedFiles: out.changedFiles.slice(0, 40),
        stderrTail: out.stderrTail.slice(-1_000),
        detailTruncated: true,
      };
    },
    () => {
      // 终极硬兜底：仅保留核心元信息与极简文本，保证 100% 落入 600 KiB 预算内
      out = {
        ...out,
        prompt: out.prompt.slice(0, 500),
        promptHistory: undefined,
        result: `${out.result.slice(0, 4_000)}\n\n[载荷超限已强制裁剪]`,
        error: out.error?.slice(0, 500),
        stderrTail: out.stderrTail.slice(-500),
        timeline: [],
        agentTree: [],
        teamTasks: [],
        subagents: [],
        changedFiles: out.changedFiles.slice(0, 10),
        detailTruncated: true,
      };
    },
  ];

  for (const stage of shrinkStages) {
    if (Buffer.byteLength(JSON.stringify(out), "utf8") <= MAX_UI_DETAIL_BYTES) break;
    stage();
  }

  return out;
}

function buildWatchCommand(taskId: string, dDir: string): string {
  const serverDir = dirname(fileURLToPath(import.meta.url));
  const watchScript = join(serverDir, "watch.mjs");
  const cleanDir = dDir.replace(/[\\/]+$/, "");
  // 使用裸 node 命令（与 mcp_config.json 一致），确保在 Windows pwsh / cmd 与 POSIX bash/zsh 均直接可执行无引号语法报错
  return `node "${watchScript}" --data-dir "${cleanDir}" ${taskId}`;
}

const dataDir = parseDataDir();
const manager = new TaskManager(dataDir);

const server = new McpServer({
  name: "dsh-workers",
  version: SERVER_VERSION,
});

registerAppResource(
  server,
  "DSH Workers Monitor",
  APP_URI,
  {
    description: "DeepSeek Harness 并行子代理实时监控面板",
    mimeType: RESOURCE_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: readMonitorHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  }),
);

// ── 1. 模型侧核心工具 ────────────────────────────────────────────────────────

const modeSchema = z
  .enum(["solo", "subagent", "teams"])
  .default("solo")
  .describe(
    "执行模式：solo=单 Agent 执行；subagent=允许内部派生子代理；teams=启用多 Agent 协作与共享任务板",
  );

const effortSchema = z
  .enum(["max", "xhigh", "high", "medium", "low", "off"])
  .default("high")
  .describe(
    "思考强度（默认 high；deepseek-official 支持 off / low / high / max，自定义 llm-pi-ai 供应商按其配置决定）",
  );

const permissionSchema = z
  .enum(["read-only", "workspace-write", "danger-full-access"])
  .default("danger-full-access")
  .describe(
    "目录权限：默认 danger-full-access（配合 --approval-policy never 免审批）；只读调研或代码审查可显式传 read-only 收窄权限",
  );

server.registerTool(
  "dsh_spawn",
  {
    title: "启动或继续 DSH 后台 Worker",
    description:
      "异步启动 DeepSeek Harness (dsh headless) 后台 Worker 并立即返回 task_id 与 watch_cmd（非阻塞，支持同轮并行启动多个）。默认不设硬超时（由调用方通过 dsh_wait/dsh_status 监控并按需 dsh_kill）。传入既有 session_id 时会原地继续同一任务（不新建重复任务卡片）。默认使用 provider=deepseek-official、model=deepseek-flash、effort=high，也可按需指定已在本地 DSH 配置的其他 provider/model/effort。",
    inputSchema: {
      title: z.string().optional().describe("简短任务名称（展示在监控面板；继续已有会话时省略可保留原标题）"),
      task: z.string().min(1).describe("完整的任务目标、涉及范围与期望返回格式"),
      cwd: z.string().min(1).describe("目标工作区绝对路径（必须为已存在目录）"),
      mode: modeSchema.optional(),
      effort: effortSchema.optional(),
      permission: permissionSchema.optional(),
      model: z
        .string()
        .optional()
        .describe("可选模型 ID（默认 deepseek-flash，也可传入本地 DSH 配置的其他模型）"),
      provider: z
        .string()
        .optional()
        .describe("可选供应商标识（默认 deepseek-official，也可传入本地 DSH 配置的 llm-pi-ai 供应商）"),
      session_id: z
        .string()
        .optional()
        .describe(
          "传入前序任务的 session_id 原地继续上一会话（复用同一 task_id，未显式传入的 mode/permission/provider/model/effort/add_dirs 默认继承原任务配置；要求相同 cwd、不可并发同会话、不可将非 teams 会话升级为 teams）",
        ),
      conversation_id: z
        .string()
        .optional()
        .describe(
          "可选但强烈建议传入：当前 Antigravity 对话的 Conversation ID（来自上下文 <user_information>），用于在监控面板中按 AGY 对话隔离过滤 DSH Worker",
        ),
      conversation_title: z
        .string()
        .optional()
        .describe("可选：当前 Antigravity 对话的简短标题（省略时服务端自动从本地 transcript 推断）"),
      add_dirs: z
        .array(z.string())
        .optional()
        .describe("workspace-write 模式下额外授权可写的物理目录（如 worktree 共享 .git）"),
      timeout_sec: z
        .number()
        .int()
        .refine((v) => v === 0 || (v >= 15 && v <= 86400), {
          message: "timeout_sec 必须为 0（无硬超时）或 15..86400 之间的整数",
        })
        .optional()
        .describe("可选单任务硬超时秒数；默认 0（无硬超时，由主模型监控或手动终止），传 15..86400 时启用自动超时"),
    },
    _meta: { ui: { visibility: ["model"] } },
  },
  async (args) => {
    try {
      const summary = manager.spawnTask({
        title: args.title,
        task: args.task,
        cwd: args.cwd,
        mode: args.mode,
        effort: args.effort,
        permission: args.permission,
        model: args.model,
        provider: args.provider,
        sessionId: args.session_id,
        conversationId: args.conversation_id,
        conversationTitle: args.conversation_title,
        addDirs: args.add_dirs,
        timeoutSec: args.timeout_sec,
      });

      const payload = {
        task_id: summary.taskId,
        title: summary.title,
        status: summary.status,
        continued: summary.continued || undefined,
        run_count: summary.runCount,
        mode: summary.mode,
        effort: summary.effort,
        permission: summary.permission,
        provider: summary.provider,
        model: summary.model,
        session_id: summary.sessionId,
        conversation_id: summary.conversationId,
        cwd: summary.cwd,
        watch_cmd: buildWatchCommand(summary.taskId, manager.getDataDir()),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `启动 DSH Worker 失败: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  },
);

server.registerTool(
  "dsh_wait",
  {
    title: "等待 DSH Worker 完成并回收结果",
    description:
      "等待一个或多个 dsh_spawn 启动的 task_id 完成，只返回精炼最终结论、session_id、遥测指标与改动文件清单（带总字符预算与心跳防超时；单次等待上限 150s 以避开宿主 180s RPC 硬超时，超时不杀后台任务，可查看进度后再次调用 dsh_wait 或 dsh_kill）。",
    inputSchema: {
      task_ids: z.array(z.string().min(1)).min(1).describe("需要等待的 task_id 列表"),
      wait_mode: z
        .enum(["all", "any"])
        .default("all")
        .optional()
        .describe("all=等待全部完成（默认）；any=任意一个完成即返回"),
      timeout_sec: z
        .number()
        .int()
        .min(1)
        .max(150)
        .default(120)
        .optional()
        .describe("本次等待窗口秒数（超时不杀后台任务），默认 120，上限 150"),
    },
    _meta: { ui: { visibility: ["model"] } },
  },
  async (args, extra) => {
    try {
      const progressToken = extra._meta?.progressToken;
      const { timedOut, cancelled, tasks } = await manager.waitTasks(
        args.task_ids,
        args.wait_mode ?? "all",
        args.timeout_sec ?? 120,
        {
          signal: extra.signal,
          onProgress:
            progressToken !== undefined
              ? (completed, total, message) => {
                  void extra
                    .sendNotification({
                      method: "notifications/progress",
                      params: {
                        progressToken,
                        progress: completed,
                        total,
                        message,
                      },
                    })
                    .catch(() => {});
                }
              : undefined,
        },
      );

      // 严格按总预算均分（无破坏总量的硬下限）并配多级 UTF-8 字节收缩循环，确保 <= 256 KiB
      const taskCount = Math.max(1, tasks.length);
      const perTaskBudget = Math.min(
        MAX_SINGLE_WAIT_RESULT_CHARS,
        Math.floor(MAX_TOTAL_WAIT_RESULT_CHARS / taskCount),
      );
      const maxFilesPerTask = Math.min(MAX_WAIT_CHANGED_FILES, Math.floor(200 / taskCount));

      let results: Array<Record<string, unknown>> = tasks.map((detail) => {
        const fullResult = detail.result ?? "";
        const truncated = perTaskBudget > 0 ? fullResult.length > perTaskBudget : fullResult.length > 0;
        const filesTruncated = detail.changedFiles.length > maxFilesPerTask;
        return {
          task_id: detail.taskId,
          title: detail.title.slice(0, 120),
          status: detail.status,
          run_count: detail.runCount,
          mode: detail.mode,
          effort: detail.effort,
          provider: detail.provider,
          model: detail.model,
          duration_sec: Number((detail.durationMs / 1000).toFixed(1)),
          session_id: detail.sessionId,
          tool_calls: detail.toolCallsCount,
          usage: detail.usage,
          telemetry: detail.telemetry,
          team_tasks:
            detail.teamTasksCount > 0
              ? `${detail.teamCompletedCount}/${detail.teamTasksCount}`
              : undefined,
          changed_files: detail.changedFiles
            .slice(0, maxFilesPerTask)
            .map((p) => (p.length > MAX_PATH_CHARS ? `${p.slice(0, MAX_PATH_CHARS)}…` : p)),
          changed_files_total: filesTruncated ? detail.changedFiles.length : undefined,
          error: detail.error?.slice(0, 1_000),
          result_file: detail.resultFile,
          result_total_chars: fullResult.length || undefined,
          result_truncated: truncated || undefined,
          result:
            perTaskBudget <= 0
              ? fullResult
                ? `[多任务批量压缩，可用 dsh_status(task_id="${detail.taskId}") 分页读取]`
                : undefined
              : truncated
                ? `${fullResult.slice(0, perTaskBudget)}\n\n[结果已截断，可用 dsh_status(task_id="${detail.taskId}", result_offset=${perTaskBudget}) 继续分页读取${detail.resultFile ? `，或读取 ${detail.resultFile}` : ""}]`
                : fullResult || undefined,
          last_activity: detail.status === "running" ? detail.lastActivity.slice(0, 160) : undefined,
        };
      });

      const waitShrinkStages: Array<() => void> = [
        () => {
          results = results.map((r) => ({
            ...r,
            changed_files: Array.isArray(r.changed_files) ? r.changed_files.slice(0, 5) : undefined,
            error: typeof r.error === "string" ? r.error.slice(0, 300) : undefined,
            result:
              typeof r.result === "string"
                ? `${r.result.slice(0, 240)}… [载荷超限已压缩，请用 dsh_status 分页]`
                : undefined,
            result_truncated: r.result ? true : r.result_truncated,
          }));
        },
        () => {
          results = results.map((r) => ({
            task_id: r.task_id,
            title: typeof r.title === "string" ? r.title.slice(0, 60) : undefined,
            status: r.status,
            session_id: r.session_id,
            duration_sec: r.duration_sec,
            result_file: r.result_file,
            error: typeof r.error === "string" ? r.error.slice(0, 120) : undefined,
          }));
        },
        () => {
          results = results.map((r) => ({
            task_id: r.task_id,
            status: r.status,
            session_id: r.session_id,
          }));
        },
      ];

      let payloadText = JSON.stringify(
        { timed_out: timedOut, cancelled: cancelled || undefined, tasks: results },
        null,
        2,
      );
      for (const stage of waitShrinkStages) {
        if (Buffer.byteLength(payloadText, "utf8") <= MAX_WAIT_PAYLOAD_BYTES) break;
        stage();
        payloadText = JSON.stringify(
          { timed_out: timedOut, cancelled: cancelled || undefined, tasks: results },
          null,
          2,
        );
      }

      return {
        content: [
          {
            type: "text",
            text: payloadText,
          },
        ],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `等待任务失败: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  },
);

server.registerTool(
  "dsh_status",
  {
    title: "查询 DSH Worker 状态或分页读取结果",
    description:
      "非阻塞查询指定 task_id 的实时进度、遥测统计、Agent 拓扑摘要与结果（支持 result_offset/result_limit 分页读取超长输出），或省略 task_id 列出最近的全部任务概览。",
    inputSchema: {
      task_id: z.string().optional().describe("可选；指定则返回该任务详情与结果，省略则返回列表"),
      cwd: z.string().optional().describe("可选；列表模式下按工作目录绝对路径过滤，避免多对话并跑时看到其他项目的任务"),
      conversation_id: z
        .string()
        .optional()
        .describe("可选；列表模式下按所属 Antigravity Conversation ID 过滤"),
      limit: z.number().int().min(1).max(50).optional().describe("列表模式下返回条数，默认 20"),
      result_offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("读取结果起始字符偏移量（分页用），默认 0"),
      result_limit: z
        .number()
        .int()
        .min(200)
        .max(24000)
        .optional()
        .describe("单次返回结果最大字符数，默认 12000"),
    },
    _meta: { ui: { visibility: ["model"] } },
  },
  async (args) => {
    try {
      if (args.task_id) {
        const detail = manager.getDetail(args.task_id);
        if (!detail) {
          return {
            isError: true,
            content: [{ type: "text", text: `未找到任务: ${args.task_id}` }],
          };
        }
        const offset = args.result_offset ?? 0;
        const limit = args.result_limit ?? MAX_SINGLE_WAIT_RESULT_CHARS;
        const totalChars = detail.result.length;
        const slice = totalChars > 0 ? detail.result.slice(offset, offset + limit) : "";
        const hasMore = offset + slice.length < totalChars;
        const filesTruncated = detail.changedFiles.length > MAX_STATUS_CHANGED_FILES;

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  task_id: detail.taskId,
                  title: detail.title,
                  status: detail.status,
                  run_count: detail.runCount,
                  mode: detail.mode,
                  effort: detail.effort,
                  permission: detail.permission,
                  provider: detail.provider,
                  model: detail.model,
                  duration_sec: Number((detail.durationMs / 1000).toFixed(1)),
                  session_id: detail.sessionId,
                  conversation_id: detail.conversationId,
                  turn: detail.turn,
                  step: detail.step,
                  total_steps: detail.totalSteps ?? detail.step,
                  tool_calls: detail.toolCallsCount,
                  last_activity: detail.lastActivity,
                  usage: detail.usage,
                  telemetry: detail.telemetry,
                  agent_tree:
                    detail.agentTree.length > 0
                      ? detail.agentTree.slice(0, MAX_UI_AGENT_NODES).map((n) => ({
                          session_id: n.sessionId,
                          parent_session_id: n.parentSessionId,
                          name: n.name.slice(0, 80),
                          label: n.label?.slice(0, 160),
                          depth: n.depth,
                          status: n.status,
                          total_steps: n.totalSteps,
                          tool_calls: n.toolCallsCount,
                          total_tokens: n.usage.totalTokens,
                          tok_per_sec: n.tokPerSec,
                          context_pct: n.contextPct,
                          last_activity: n.lastActivity.slice(0, 160),
                        }))
                      : undefined,
                  team_tasks: sanitizeTeamTasks(detail.teamTasks, MAX_UI_TEAM_TASKS, 240).tasks,
                  changed_files: detail.changedFiles
                    .slice(0, MAX_STATUS_CHANGED_FILES)
                    .map((p) => (p.length > MAX_PATH_CHARS ? `${p.slice(0, MAX_PATH_CHARS)}…` : p)),
                  changed_files_total: filesTruncated ? detail.changedFiles.length : undefined,
                  error: detail.error?.slice(0, 2_000),
                  result_file: detail.resultFile,
                  result_offset: offset,
                  result_total_chars: totalChars,
                  result_has_more: hasMore || undefined,
                  result: slice || undefined,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const list = manager.listSummaries(args.limit ?? 20, args.cwd, args.conversation_id).map((t) => ({
        task_id: t.taskId,
        title: t.title,
        status: t.status,
        run_count: t.runCount,
        mode: t.mode,
        effort: t.effort,
        provider: t.provider,
        model: t.model,
        duration_sec: Number((t.durationMs / 1000).toFixed(1)),
        step: t.step,
        total_steps: t.totalSteps ?? t.step,
        tool_calls: t.toolCallsCount,
        session_id: t.sessionId,
        conversation_id: t.conversationId,
        last_activity: t.lastActivity,
      }));

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ diagnostics: manager.getDiagnostics(), tasks: list }, null, 2),
          },
        ],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `查询状态失败: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  },
);

server.registerTool(
  "dsh_kill",
  {
    title: "终止运行中的 DSH Worker",
    description: "立即终止一个或多个正在运行的 DSH 后台任务（连同整个子进程树）。",
    inputSchema: {
      task_ids: z.array(z.string().min(1)).min(1).describe("要终止的 task_id 列表"),
    },
    _meta: { ui: { visibility: ["model"] } },
  },
  async (args) => {
    const outcomes = args.task_ids.map((id) => {
      try {
        const s = manager.killTask(id);
        const releasing = Boolean(s.wasRunning && s.sessionId);
        return {
          task_id: id,
          status: s.status,
          lock_releasing: releasing || undefined,
          hint: releasing ? "进程树终止中，若需立即同 session_id 续跑请等待约 2-3s 待会话写锁释放" : undefined,
        };
      } catch (err) {
        return {
          task_id: id,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
    return {
      content: [{ type: "text", text: JSON.stringify({ outcomes }, null, 2) }],
    };
  },
);

// ── 2. MCP App 监控面板入口工具 ─────────────────────────────────────────────

registerAppTool(
  server,
  "open_dsh_monitor",
  {
    title: "DSH Workers 实时监控面板",
    description:
      "在 Antigravity 右侧辅助面板（或全屏视图）打开 DSH Workers 实时监控看板，查看各 Worker 思考流、工具调用、Agents 拓扑树、Teams 任务板、改动文件与控制按钮。",
    inputSchema: {
      selected_task_id: z.string().optional().describe("可选，打开面板时默认聚焦的 task_id"),
      cwd: z.string().optional().describe("可选，打开面板时默认筛选的工作目录绝对路径"),
      conversation_id: z
        .string()
        .optional()
        .describe("可选但强烈建议传入：当前 Antigravity 对话的 Conversation ID，传入后面板自动绑定并默认仅显示本对话的 DSH Worker"),
      conversation_title: z
        .string()
        .optional()
        .describe("可选：当前对话标题，省略时自动从本地 transcript 推断"),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "DSH Workers", hideFloatingComposer: true },
          { type: "global", title: "DSH Workers" },
        ],
      },
    },
  },
  async (args) => {
    try {
      let boundConvId: string | null = null;
      if (args?.conversation_id?.trim()) {
        const normalized = normalizeConversationId(args.conversation_id);
        if (!normalized) {
          throw new Error(`非法 conversation_id: ${args.conversation_id}`);
        }
        boundConvId = normalized;
      }
      const boundConvTitle = boundConvId
        ? resolveConversationTitle(boundConvId, args?.conversation_title)
        : null;
      const tasks = manager
        .listSummaries(100, args?.cwd, boundConvId ?? undefined)
        .map(compactSummaryForUi);
      const diagnostics = manager.getDiagnostics();
      const conversationBuckets = manager.listConversationBuckets();
      const cwdBuckets = manager.listCwdBuckets(boundConvId ?? undefined);
      const running = tasks.filter((t) => t.status === "running").length;
      return {
        content: [
          {
            type: "text",
            text: `DSH Workers 监控面板已就绪：运行中 ${running} 个，总计 ${tasks.length} 个任务。`,
          },
        ],
        structuredContent: {
          diagnostics,
          tasks,
          conversationBuckets,
          cwdBuckets,
          conversationFilter: boundConvId,
          boundConversationId: boundConvId,
          boundConversationTitle: boundConvTitle,
          cwdFilter: args?.cwd ?? null,
          selectedTaskId: args?.selected_task_id ?? null,
        },
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `打开监控面板失败: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  },
);

// ── 3. 仅 App 面板可调用的隐藏工具（visibility: ["app"]，支持用户在 UI 自由选模型与强度） ──

registerAppTool(
  server,
  "app_list_tasks",
  {
    title: "刷新任务列表（仅 UI）",
    description: "供监控面板轮询任务列表快照（支持按 conversation_id 与 cwd 服务端过滤并附带完整对话桶/目录桶）。",
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional(),
      cwd: z.string().optional(),
      conversation_id: z.string().optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async (args) => {
    try {
      const tasks = manager
        .listSummaries(args?.limit ?? 100, args?.cwd, args?.conversation_id)
        .map(compactSummaryForUi);
      const diagnostics = manager.getDiagnostics();
      const conversationBuckets = manager.listConversationBuckets();
      const cwdBuckets = manager.listCwdBuckets(args?.conversation_id);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { diagnostics, tasks, conversationBuckets, cwdBuckets },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

registerAppTool(
  server,
  "app_get_task_detail",
  {
    title: "读取任务实时详情（仅 UI）",
    description: "供监控面板拉取单任务时间线、Agents 拓扑、Teams 任务板、修改文件与诊断日志（严格 UTF-8 <= 600 KiB 硬上限）。",
    inputSchema: {
      task_id: z.string().min(1),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async (args) => {
    try {
      const detail = manager.getDetail(args.task_id);
      if (!detail) {
        return {
          isError: true,
          content: [{ type: "text", text: `Task not found: ${args.task_id}` }],
        };
      }
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { detail: compactDetailForUi(detail) },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

registerAppTool(
  server,
  "app_kill_task",
  {
    title: "终止任务（仅 UI）",
    description: "供监控面板按钮终止运行中的 DSH Worker。",
    inputSchema: {
      task_id: z.string().min(1),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async (args) => {
    try {
      const summary = manager.killTask(args.task_id);
      return {
        content: [{ type: "text", text: "killed" }],
        structuredContent: { task: compactSummaryForUi(summary) },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

registerAppTool(
  server,
  "app_delete_task",
  {
    title: "删除任务记录（仅 UI）",
    description: "供监控面板删除单条历史任务记录。",
    inputSchema: {
      task_id: z.string().min(1),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async (args) => {
    try {
      const deleted = manager.deleteTask(args.task_id);
      return {
        content: [{ type: "text", text: deleted ? "deleted" : "not_found" }],
        structuredContent: { deleted },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

registerAppTool(
  server,
  "app_clear_finished",
  {
    title: "清理已结束任务（仅 UI）",
    description: "清理所有非运行且未被等待的任务记录（支持按 conversation_id 与 cwd 限定范围，避免误删其他对话记录）。",
    inputSchema: {
      cwd: z.string().optional(),
      conversation_id: z.string().optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async (args) => {
    try {
      const removed = manager.clearFinished(args?.cwd, args?.conversation_id);
      return {
        content: [{ type: "text", text: `removed ${removed}` }],
        structuredContent: { removed },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

registerAppTool(
  server,
  "app_spawn_task",
  {
    title: "从面板发起任务或追问（仅 UI）",
    description: "允许用户在监控面板内自由选择模型/强度发起 DSH 任务，或对已有 session_id 原地继续执行。",
    inputSchema: {
      title: z.string().optional(),
      task: z.string().min(1),
      cwd: z.string().min(1),
      mode: modeSchema.optional(),
      effort: effortSchema.optional(),
      permission: permissionSchema.optional(),
      provider: z.string().optional(),
      model: z.string().optional(),
      session_id: z.string().optional(),
      conversation_id: z.string().optional(),
      conversation_title: z.string().optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  async (args) => {
    try {
      const summary = manager.spawnTask({
        title: args.title,
        task: args.task,
        cwd: args.cwd,
        mode: args.mode,
        effort: args.effort,
        permission: args.permission,
        provider: args.provider,
        model: args.model,
        sessionId: args.session_id,
        conversationId: args.conversation_id,
        conversationTitle: args.conversation_title,
      });
      return {
        content: [{ type: "text", text: summary.taskId }],
        structuredContent: { task: compactSummaryForUi(summary) },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

let shuttingDown = false;
const handleExit = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  manager.shutdownAll();
  process.exit(0);
};
process.on("SIGINT", handleExit);
process.on("SIGTERM", handleExit);
process.stdin.on("close", handleExit);

const transport = new StdioServerTransport();
await server.connect(transport);
