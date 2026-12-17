import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type WriteStream,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import YAML from "yaml";
import {
  backfillConversationAttribution,
  normalizeConversationFilter,
  normalizeConversationId,
  resolveConversationTitle,
  sanitizeConversationTitle,
  tryResolveConversationTitle,
  UNASSIGNED_CONVERSATION_ID,
} from "./conversation-resolver.js";
import {
  buildCmdExeArgs,
  CORDIS_JS_TAG,
  findProviderModelOption,
  listAvailableProviders,
  loadDesktopInheritedConfig,
  resolveDshLaunch,
  type DesktopInheritedConfig,
  type InheritedPluginPatch,
} from "./dsh-locator.js";
import { inspectDshSession, mergeTeamTaskLists } from "./session-inspector.js";
import type {
  AgentTreeNode,
  ConversationBucket,
  PermissionMode,
  ReasoningEffort,
  SpawnTaskInput,
  SubagentMember,
  TaskDetail,
  TaskStatus,
  TaskSummary,
  TeamBoardTask,
  TimelineItem,
  TokenUsage,
  WorkerMode,
} from "./types.js";

const MAX_TIMELINE_ITEMS = 300;
const MAX_STDERR_CHARS = 16_000;
const MAX_PREVIEW_CHARS = 800;
const MAX_RETAINED_FINISHED = 60;
const MAX_PROMPT_HISTORY_ITEMS = 20;
const MAX_PROMPT_HISTORY_CHARS = 16_000;
const MAX_WAIT_TIMEOUT_SEC = 150;
const DEFAULT_WAIT_TIMEOUT_SEC = 120;
const DEEPSEEK_OFFICIAL_EFFORTS = new Set<ReasoningEffort>(["off", "low", "high", "max"]);

interface PendingToolInput {
  tool: string;
  input: unknown;
}

interface TaskRecord {
  detail: TaskDetail;
  child?: ChildProcess;
  rl?: ReadlineInterface;
  eventsStream?: WriteStream;
  timer?: NodeJS.Timeout;
  patchFile: string;
  taskDir: string;
  promptFile: string;
  eventsFile: string;
  resultFilePath: string;
  currentRunStderr: string;
  toolCallIndex: Map<string, TimelineItem>;
  pendingToolInputs: Map<string, PendingToolInput>;
  /** 内部看板映射，保留 deleted 墓碑以防旧 revision 复活，对外展示时统一过滤 */
  teamTaskMap: Map<string, TeamBoardTask>;
  changedFileSet: Set<string>;
}

export interface CwdBucket {
  cwd: string;
  count: number;
  running: number;
}

function parseOptionalConversationFilter(raw?: string): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = normalizeConversationFilter(trimmed);
  if (!normalized) {
    throw new Error(`非法 conversation_id: ${raw}`);
  }
  return normalized;
}

function matchesConversationFilter(detail: TaskDetail, convFilter: string | null): boolean {
  if (!convFilter) return true;
  if (convFilter === UNASSIGNED_CONVERSATION_ID) return !detail.conversationId;
  return detail.conversationId === convFilter;
}

/**
 * 列表排序规则：运行中任务（status === "running"）始终置顶，同状态按最近活跃时间倒序。
 */
function compareTasksForList(a: TaskDetail, b: TaskDetail): number {
  const aRunning = a.status === "running" ? 1 : 0;
  const bRunning = b.status === "running" ? 1 : 0;
  if (aRunning !== bRunning) return bRunning - aRunning;
  const aTs = a.updatedAt ?? a.startedAt;
  const bTs = b.updatedAt ?? b.startedAt;
  if (bTs !== aTs) return bTs - aTs;
  return b.startedAt - a.startedAt;
}

/**
 * 规范化工作目录路径以用于跨任务/过滤比较：
 * - requireAbsolute=true 时严格校验绝对路径，防止相对路径误解析到 MCP Server 进程 cwd
 * - 去除末尾冗余分隔符（保留盘符根或 "/"）
 * - 仅在 Windows 下做大小写不敏感归一，避免在大小写敏感文件系统误合并不同目录
 */
export function normalizeCwdForCompare(raw: string, requireAbsolute = true): string {
  const trimmed = raw.trim();
  if (requireAbsolute && !isAbsolute(trimmed)) {
    throw new Error(`工作目录必须为绝对路径: ${raw}`);
  }
  let resolved = resolve(trimmed);
  // 去掉非根目录尾斜杠
  if (resolved.length > 1 && !/^[a-zA-Z]:[\\/]$/.test(resolved)) {
    resolved = resolved.replace(/[\\/]+$/, "");
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * 管理所有 DSH headless 子进程生命周期、动态 YAML Patch、实时 NDJSON 事件解析、
 * 同 session_id 原地续跑与原子持久化。
 * 默认复用本地 DSH 配置（llm-deepseek + deepseek-flash + reasoningEffort: high），
 * 默认无硬超时（由调用方监控或手动终止），并可按 DSH_ALLOWED_MCPS 环境变量按需继承 MCP。
 */
export class TaskManager {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly events = new EventEmitter();
  private readonly activeWaitRefs = new Map<string, number>();
  private readonly runningSessionIds = new Set<string>();
  private readonly tasksRoot: string;
  private readonly patchesRoot: string;
  private readonly dshLaunch = resolveDshLaunch();

  constructor(private readonly dataDir: string) {
    this.tasksRoot = join(dataDir, "tasks");
    this.patchesRoot = join(dataDir, "patches");
    mkdirSync(this.tasksRoot, { recursive: true });
    mkdirSync(this.patchesRoot, { recursive: true });
    this.events.setMaxListeners(100);
    this.loadPersistedTasks();
  }

  getDataDir(): string {
    return this.dataDir;
  }

  getDiagnostics() {
    const inherited = loadDesktopInheritedConfig();
    let activeCount = 0;
    for (const rec of this.tasks.values()) {
      if (rec.detail.status === "running") activeCount += 1;
    }
    return {
      dataDir: this.dataDir,
      dshSource: this.dshLaunch.source,
      defaultBaseUrl: inherited.deepseekBaseUrl,
      providers: listAvailableProviders(),
      mountedMcps: Object.keys(inherited.inheritedMcpServers),
      configWarning: inherited.configWarning,
      activeCount,
      totalCount: this.tasks.size,
    };
  }

  /**
   * 汇总当前保留的全部任务目录桶（支持按 conversationId 收窄，并按运行中优先 → 最近活跃倒序）。
   */
  listCwdBuckets(conversationId?: string): CwdBucket[] {
    const convFilter = parseOptionalConversationFilter(conversationId);
    const buckets = new Map<string, { cwd: string; count: number; running: number; latestTs: number }>();
    for (const rec of this.tasks.values()) {
      if (!matchesConversationFilter(rec.detail, convFilter)) continue;
      const key = normalizeCwdForCompare(rec.detail.cwd, false);
      const ts = rec.detail.updatedAt ?? rec.detail.startedAt;
      const existing = buckets.get(key);
      if (existing) {
        existing.count += 1;
        if (rec.detail.status === "running") existing.running += 1;
        if (ts > existing.latestTs) {
          existing.latestTs = ts;
          existing.cwd = rec.detail.cwd;
        }
      } else {
        buckets.set(key, {
          cwd: rec.detail.cwd,
          count: 1,
          running: rec.detail.status === "running" ? 1 : 0,
          latestTs: ts,
        });
      }
    }
    return Array.from(buckets.values())
      .sort((a, b) => {
        const aActive = a.running > 0 ? 1 : 0;
        const bActive = b.running > 0 ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        return b.latestTs - a.latestTs;
      })
      .map(({ cwd, count, running }) => ({ cwd, count, running }));
  }

  /**
   * 汇总全部 AGY 对话桶（包含运行中任务的对话始终置顶，其次按最近活跃时间倒序）。
   */
  listConversationBuckets(): ConversationBucket[] {
    const buckets = new Map<
      string,
      { conversationId: string; title?: string; count: number; running: number; latestTs: number }
    >();
    for (const rec of this.tasks.values()) {
      const convId = rec.detail.conversationId || UNASSIGNED_CONVERSATION_ID;
      const ts = rec.detail.updatedAt ?? rec.detail.startedAt;
      const explicitTitle = rec.detail.conversationTitle;
      const existing = buckets.get(convId);
      if (existing) {
        existing.count += 1;
        if (rec.detail.status === "running") existing.running += 1;
        if (ts >= existing.latestTs) {
          existing.latestTs = ts;
          if (explicitTitle) existing.title = explicitTitle;
        } else if (!existing.title && explicitTitle) {
          existing.title = explicitTitle;
        }
      } else {
        buckets.set(convId, {
          conversationId: convId,
          title: explicitTitle,
          count: 1,
          running: rec.detail.status === "running" ? 1 : 0,
          latestTs: ts,
        });
      }
    }

    return Array.from(buckets.values())
      .sort((a, b) => {
        const aActive = a.running > 0 ? 1 : 0;
        const bActive = b.running > 0 ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        return b.latestTs - a.latestTs;
      })
      .map((b) => ({
        conversationId: b.conversationId,
        title: resolveConversationTitle(b.conversationId, b.title),
        count: b.count,
        running: b.running,
        latestTs: b.latestTs,
      }));
  }

  spawnTask(input: SpawnTaskInput): TaskSummary & { continued?: boolean } {
    const rawCwd = input.cwd.trim();
    if (!isAbsolute(rawCwd)) {
      throw new Error(`工作目录必须为绝对路径: ${input.cwd}`);
    }
    const cwd = resolve(rawCwd);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new Error(`工作目录不存在或不是文件夹: ${cwd}`);
    }

    // 1) 先校验并查找既有 session_id，确保原地续跑默认继承原任务的 mode/permission/provider/model/effort/addDirs/cwd
    let sessionId: string | undefined;
    let existingRecord: TaskRecord | undefined;
    if (input.sessionId !== undefined) {
      const trimmedSid = input.sessionId.trim();
      if (!trimmedSid) {
        throw new Error("session_id 不能为空白字符串");
      }
      if (trimmedSid.startsWith("-")) {
        throw new Error(`非法 session_id（不能以 '-' 开头）: ${trimmedSid}`);
      }
      if (this.runningSessionIds.has(trimmedSid)) {
        throw new Error(`会话 ${trimmedSid} 当前正在运行或退出清理中，禁止并发续跑同一 session_id`);
      }
      existingRecord = this.findLatestRecordBySessionId(trimmedSid);
      if (existingRecord) {
        if (existingRecord.detail.status === "running") {
          throw new Error(`会话 ${trimmedSid} 当前正在运行中，禁止并发续跑同一 session_id`);
        }
        if ((this.activeWaitRefs.get(existingRecord.detail.taskId) ?? 0) > 0) {
          throw new Error(`会话 ${trimmedSid} 关联任务正在被 dsh_wait 回收，请稍后再继续`);
        }
        if (
          normalizeCwdForCompare(existingRecord.detail.cwd, false) !==
          normalizeCwdForCompare(cwd, false)
        ) {
          throw new Error(
            `继续既有会话 (${trimmedSid}) 必须使用相同工作目录。原目录: ${existingRecord.detail.cwd}，收到: ${cwd}`,
          );
        }
      }
      sessionId = trimmedSid;
    }

    // 原地续跑时使用原任务记录的精确大小写 cwd，满足 DSH assertAdoptable 的严格字符串比较 (header.cwd === cwd)
    const effectiveCwd = existingRecord ? existingRecord.detail.cwd : cwd;
    const prevDetail = existingRecord?.detail;

    const mode: WorkerMode = input.mode ?? prevDetail?.mode ?? "solo";
    const permission: PermissionMode =
      input.permission ?? prevDetail?.permission ?? "danger-full-access";
    const provider = input.provider?.trim() || prevDetail?.provider || "deepseek-official";
    const explicitModel =
      input.model?.trim() ||
      (prevDetail && provider === prevDetail.provider ? prevDetail.model : undefined);
    const explicitTitle = input.title?.trim();
    const rawConvId = input.conversationId?.trim();
    let explicitConvId: string | undefined;
    if (rawConvId) {
      explicitConvId = normalizeConversationId(rawConvId);
      if (!explicitConvId) {
        throw new Error(`非法 conversation_id: ${input.conversationId}`);
      }
    }
    const effectiveConvId = explicitConvId ?? prevDetail?.conversationId;
    const explicitConvTitle = sanitizeConversationTitle(input.conversationTitle, 40);
    // 仅持久化显式或实际解析出的真实标题；未解析到时留 undefined，避免将 fallback "对话 xxxxxxxx" 永久固化
    const effectiveConvTitle = effectiveConvId
      ? tryResolveConversationTitle(
          effectiveConvId,
          explicitConvTitle ??
            (prevDetail?.conversationId === effectiveConvId ? prevDetail.conversationTitle : undefined),
        )
      : undefined;
    // 默认无硬超时（0 = 由主模型监控或在面板手动终止）；仅当显式传入 >0 秒数时才启用自动超时
    const timeoutSec =
      input.timeoutSec !== undefined && input.timeoutSec > 0
        ? clampNumber(input.timeoutSec, 15, 86_400)
        : 0;

    // 校验 teams 能力：基于会话创建时的初始 teamsCapable，防止非 teams 升级，且避免临时切 mode 永久锁死 teams 会话
    if (existingRecord && mode === "teams") {
      const priorTeamsCapable =
        existingRecord.detail.teamsCapable ?? existingRecord.detail.mode === "teams";
      if (!priorTeamsCapable) {
        throw new Error(
          `dsh 仅在新建会话时激活 Teams 看板，无法将既有 ${existingRecord.detail.mode} 会话 (${sessionId}) 续跑升级为 teams，请省略 session_id 启动新任务`,
        );
      }
    }

    const inherited = loadDesktopInheritedConfig();
    let model: string;
    let effort: ReasoningEffort;

    if (provider === "deepseek-official") {
      model = explicitModel || "deepseek-flash";
      const inheritedEffort =
        prevDetail && prevDetail.provider === provider && prevDetail.model === model
          ? prevDetail.effort
          : undefined;
      effort = input.effort ?? inheritedEffort ?? "high";
      if (!DEEPSEEK_OFFICIAL_EFFORTS.has(effort)) {
        throw new Error(
          `deepseek-official 仅支持 reasoningEffort 为 off / low / high / max（收到: "${effort}"）`,
        );
      }
    } else {
      const providerCfg = inherited.piAiProviders[provider];
      if (!providerCfg) {
        const available = ["deepseek-official", ...Object.keys(inherited.piAiProviders)].join(", ");
        throw new Error(
          `未在本地 DSH 配置（cordis.patch.yml）中找到 provider "${provider}"。当前可用: ${available}`,
        );
      }
      const providerOpt = listAvailableProviders().find((p) => p.provider === provider);
      if (!explicitModel) {
        const availableModels = providerOpt?.models.map((m) => m.id).join(", ") || "（无）";
        throw new Error(
          `使用自定义 provider "${provider}" 时必须指定 model。当前可用模型: ${availableModels}`,
        );
      }
      model = explicitModel;
      const modelOpt = findProviderModelOption(provider, model);
      if (providerOpt && providerOpt.models.length > 0 && !modelOpt) {
        throw new Error(
          `provider "${provider}" 下未配置模型 "${model}"。当前可用: ${providerOpt.models.map((m) => m.id).join(", ")}`,
        );
      }
      const supported = modelOpt?.supportedEfforts ?? ["off"];
      const inheritedEffort =
        prevDetail &&
        prevDetail.provider === provider &&
        prevDetail.model === model &&
        supported.includes(prevDetail.effort)
          ? prevDetail.effort
          : undefined;
      effort = input.effort ?? inheritedEffort ?? supported[0] ?? "off";
      if (!supported.includes(effort)) {
        throw new Error(
          `模型 "${provider}/${model}" 仅支持 reasoningEffort 为 ${supported.join(" / ")}（收到: "${effort}"）`,
        );
      }
    }

    // 继承既有 addDirs 并合并本次新传入的 addDirs
    const normalizedAddDirSet = new Set<string>();
    for (const prevDir of prevDetail?.addDirs ?? []) {
      if (existsSync(prevDir) && statSync(prevDir).isDirectory()) {
        normalizedAddDirSet.add(prevDir);
      }
    }
    if (input.addDirs?.length) {
      for (const rawDir of input.addDirs) {
        const trimmedDir = rawDir.trim();
        if (!trimmedDir) continue;
        if (trimmedDir.startsWith("-")) {
          throw new Error(`非法 add_dir 路径: ${trimmedDir}`);
        }
        const resolvedDir = isAbsolute(trimmedDir)
          ? resolve(trimmedDir)
          : resolve(effectiveCwd, trimmedDir);
        if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
          throw new Error(`add_dir 不存在或不是目录: ${resolvedDir}`);
        }
        normalizedAddDirSet.add(resolvedDir);
      }
    }
    const normalizedAddDirs = Array.from(normalizedAddDirSet);

    const isContinuation = Boolean(existingRecord);
    const taskId = existingRecord
      ? existingRecord.detail.taskId
      : `dsh-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const nextRun = existingRecord ? (existingRecord.detail.runCount ?? 1) + 1 : 1;
    const taskDir = existingRecord ? existingRecord.taskDir : join(this.tasksRoot, taskId);
    const promptFile = existingRecord ? existingRecord.promptFile : join(taskDir, "prompt.md");
    const resultFilePath = existingRecord
      ? existingRecord.resultFilePath
      : join(taskDir, "result.md");
    const eventsFile = existingRecord ? existingRecord.eventsFile : join(taskDir, "events.jsonl");
    const patchFile = join(
      this.patchesRoot,
      nextRun > 1 ? `${taskId}-r${nextRun}.yml` : `${taskId}.yml`,
    );

    if (!isContinuation) {
      mkdirSync(taskDir, { recursive: true });
    }
    writeFileSync(
      patchFile,
      this.buildPatchYaml({ mode, effort, model, provider, inherited }),
      "utf8",
    );

    const dshArgs: string[] = [
      ...this.dshLaunch.prefixArgs,
      "--profile",
      "headless",
      "--patch",
      patchFile,
      "--permission-mode",
      permission,
      "--approval-policy",
      "never",
      "--json",
    ];
    if (sessionId) {
      dshArgs.push("--session-id", sessionId);
    }
    for (const dir of normalizedAddDirs) {
      dshArgs.push("--add-dir", dir);
    }
    dshArgs.push("-");

    let child: ChildProcess;
    try {
      const spawnCommand = this.dshLaunch.useCmdShell
        ? process.env.ComSpec || "cmd.exe"
        : this.dshLaunch.command;
      const spawnArgs = this.dshLaunch.useCmdShell
        ? buildCmdExeArgs(this.dshLaunch.command, dshArgs)
        : dshArgs;

      child = spawn(spawnCommand, spawnArgs, {
        cwd: effectiveCwd,
        env: { ...process.env, ...this.dshLaunch.envOverlay },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: this.dshLaunch.useCmdShell,
        detached: process.platform !== "win32",
      });
    } catch (err) {
      if (!isContinuation) safeRm(taskDir);
      safeRm(patchFile);
      throw new Error(`启动 dsh 进程失败: ${err instanceof Error ? err.message : String(err)}`);
    }

    const now = Date.now();
    let record: TaskRecord;

    if (existingRecord) {
      // 原地沿用同一任务记录，避免相同 session_id 产生重复任务卡片
      record = existingRecord;
      const detail = record.detail;
      const prevDuration = computeDuration(detail);

      if (!Array.isArray(detail.promptHistory) || detail.promptHistory.length === 0) {
        detail.promptHistory = [
          {
            run: 1,
            prompt: truncate(detail.prompt, MAX_PROMPT_HISTORY_CHARS),
            startedAt: detail.startedAt,
          },
        ];
      }
      detail.promptHistory.push({
        run: nextRun,
        prompt: truncate(input.task, MAX_PROMPT_HISTORY_CHARS),
        startedAt: now,
      });
      if (detail.promptHistory.length > MAX_PROMPT_HISTORY_ITEMS) {
        detail.promptHistory.splice(0, detail.promptHistory.length - MAX_PROMPT_HISTORY_ITEMS);
      }

      detail.prompt = truncate(input.task, MAX_PROMPT_HISTORY_CHARS);
      if (explicitTitle) {
        detail.title = explicitTitle.slice(0, 80);
      }
      if (effectiveConvId) {
        detail.conversationId = effectiveConvId;
        detail.conversationTitle = effectiveConvTitle;
      }
      detail.teamsCapable = detail.teamsCapable ?? detail.mode === "teams";
      detail.addDirs = normalizedAddDirs.length > 0 ? normalizedAddDirs : undefined;
      detail.childPid = child.pid;
      detail.childPatchName = basename(patchFile);
      detail.ownerServerPid = process.pid;
      detail.mode = mode;
      detail.effort = effort;
      detail.permission = permission;
      detail.provider = provider;
      detail.model = model;
      detail.status = "running";
      detail.priorDurationMs = prevDuration;
      detail.runStartedAt = now;
      detail.endedAt = undefined;
      detail.updatedAt = now;
      detail.durationMs = prevDuration;
      detail.runCount = nextRun;
      detail.exitCode = undefined;
      detail.error = undefined;
      detail.result = "";
      detail.resultPreview = undefined;
      detail.snapshotFinalized = false;
      detail.lastActivity = `第 ${nextRun} 次继续执行中…`;

      // 移除上一轮落盘的旧 result.md，防止续跑运行中/失败时返回过期结果文件
      safeRm(record.resultFilePath);

      // 分段隔离 stderr，避免上一轮 stderr 污染本轮失败归因
      record.currentRunStderr = "";
      if (detail.stderrTail.trim()) {
        detail.stderrTail = tailAppend(
          detail.stderrTail,
          `\n--- 第 ${nextRun} 次继续执行 stderr ---\n`,
          MAX_STDERR_CHARS,
        );
      }

      pushTimeline(detail, {
        id: `run-${nextRun}-${now}`,
        ts: now,
        kind: "status",
        turn: detail.turn + 1,
        text: `第 ${nextRun} 次继续执行：${compactOneLine(input.task, 140)}`,
      });

      try {
        appendFileSync(
          promptFile,
          `\n\n---\n\n## 第 ${nextRun} 次继续执行 (${new Date(now).toISOString()})\n\n${input.task}`,
          "utf8",
        );
      } catch {
        // 忽略追加失败
      }

      safeRm(record.patchFile);
      record.patchFile = patchFile;
      record.child = child;
      record.toolCallIndex.clear();
      record.pendingToolInputs.clear();
    } else {
      const title = (explicitTitle || inferTitle(input.task)).slice(0, 80);
      writeFileSync(promptFile, input.task, "utf8");

      const detail: TaskDetail = {
        taskId,
        title,
        cwd: effectiveCwd,
        conversationId: effectiveConvId,
        conversationTitle: effectiveConvTitle,
        mode,
        teamsCapable: mode === "teams",
        addDirs: normalizedAddDirs.length > 0 ? normalizedAddDirs : undefined,
        childPid: child.pid,
        childPatchName: basename(patchFile),
        ownerServerPid: process.pid,
        effort,
        permission,
        model,
        provider,
        status: "running",
        startedAt: now,
        runStartedAt: now,
        priorDurationMs: 0,
        updatedAt: now,
        durationMs: 0,
        runCount: 1,
        parentSessionId: sessionId,
        sessionId,
        turn: 0,
        step: 0,
        totalSteps: 0,
        toolCallsCount: 0,
        lastActivity: "正在启动 DSH 引擎…",
        usage: emptyUsage(),
        teamTasksCount: 0,
        teamCompletedCount: 0,
        subagentsCount: 0,
        changedFiles: [],
        prompt: truncate(input.task, MAX_PROMPT_HISTORY_CHARS),
        promptHistory: [
          { run: 1, prompt: truncate(input.task, MAX_PROMPT_HISTORY_CHARS), startedAt: now },
        ],
        result: "",
        stderrTail: "",
        timeline: [],
        teamTasks: [],
        subagents: [],
        agentTree: [],
        snapshotFinalized: false,
      };

      record = {
        detail,
        child,
        patchFile,
        taskDir,
        promptFile,
        eventsFile,
        resultFilePath,
        currentRunStderr: "",
        toolCallIndex: new Map(),
        pendingToolInputs: new Map(),
        teamTaskMap: new Map(),
        changedFileSet: new Set(),
      };
      this.tasks.set(taskId, record);
    }

    const eventsStream = createWriteStream(eventsFile, { flags: "a", encoding: "utf8" });
    eventsStream.on("error", () => {});
    record.eventsStream = eventsStream;

    if (sessionId) {
      this.runningSessionIds.add(sessionId);
    }
    this.persistMeta(record);

    // 绑定当前子进程引用，防止原地续跑时旧进程的延迟 close 误操作新进程状态
    const currentChild = child;

    currentChild.stdin?.on("error", () => {});
    currentChild.stdin?.end(input.task, "utf8");

    if (currentChild.stdout) {
      const rl = createInterface({ input: currentChild.stdout, crlfDelay: Infinity });
      record.rl = rl;
      rl.on("line", (line) => {
        if (record.child !== currentChild || record.detail.status !== "running") return;
        const trimmed = line.trim();
        if (!trimmed) return;
        record.eventsStream?.write(`${trimmed}\n`);
        this.handleNdjsonLine(record, trimmed);
      });
    }

    currentChild.stderr?.setEncoding("utf8");
    currentChild.stderr?.on("data", (chunk: string) => {
      if (record.child !== currentChild || record.detail.status !== "running") return;
      record.currentRunStderr = tailAppend(record.currentRunStderr, chunk, MAX_STDERR_CHARS);
      record.detail.stderrTail = tailAppend(record.detail.stderrTail, chunk, MAX_STDERR_CHARS);
    });

    currentChild.on("error", (err) => {
      if (record.child !== currentChild) return;
      this.finalizeTask(record, "failed", null, `启动 dsh 进程失败: ${err.message}`);
    });

    currentChild.on("close", (code) => {
      if (record.child !== currentChild) return;
      if (record.detail.status !== "running") return;
      if (code === 0 && !record.detail.error) {
        this.finalizeTask(record, "completed", code);
      } else {
        const errHint =
          record.detail.error ||
          extractStderrError(record.currentRunStderr) ||
          `进程异常退出 (exit ${code})`;
        this.finalizeTask(record, "failed", code, errHint);
      }
    });

    if (timeoutSec > 0) {
      record.timer = setTimeout(() => {
        if (record.child !== currentChild || record.detail.status !== "running") return;
        this.terminateRecordAsync(
          record,
          "timed_out",
          `超过最大超时时间 ${timeoutSec}s，已自动终止`,
        );
      }, timeoutSec * 1000);
      record.timer.unref();
    }

    return {
      ...this.toSummary(record.detail),
      continued: isContinuation || undefined,
    };
  }

  async waitTasks(
    taskIds: string[],
    waitMode: "all" | "any" = "all",
    timeoutSec = DEFAULT_WAIT_TIMEOUT_SEC,
    options?: {
      signal?: AbortSignal;
      onProgress?: (completed: number, total: number, message: string) => void;
      progressIntervalMs?: number;
    },
  ): Promise<{ timedOut: boolean; cancelled: boolean; tasks: TaskDetail[] }> {
    const validIds = Array.from(new Set(taskIds));
    const missing = validIds.filter((id) => !this.tasks.has(id));
    if (missing.length > 0) {
      throw new Error(`未找到以下 task_id: ${missing.join(", ")}`);
    }

    const snapshots = new Map<string, TaskDetail>();
    for (const id of validIds) {
      snapshots.set(id, { ...this.tasks.get(id)!.detail });
      this.activeWaitRefs.set(id, (this.activeWaitRefs.get(id) ?? 0) + 1);
    }

    const readStatusQuick = (id: string): { status: TaskStatus; title: string; step: number } => {
      const rec = this.tasks.get(id);
      if (rec) {
        return {
          status: rec.detail.status,
          title: rec.detail.title,
          step: rec.detail.totalSteps ?? rec.detail.step,
        };
      }
      const fallback = snapshots.get(id)!;
      return {
        status: fallback.status === "running" ? "cancelled" : fallback.status,
        title: fallback.title,
        step: fallback.totalSteps ?? fallback.step,
      };
    };

    const readFinalDetailSafe = (id: string): TaskDetail => {
      const detail = this.getDetail(id);
      if (detail) {
        snapshots.set(id, detail);
        return detail;
      }
      const fallback = snapshots.get(id)!;
      return fallback.status === "running"
        ? { ...fallback, status: "cancelled", error: fallback.error ?? "等待期间任务记录被移除" }
        : fallback;
    };

    const isDone = () => {
      const statuses = validIds.map((id) => readStatusQuick(id).status);
      return waitMode === "any"
        ? statuses.some((s) => s !== "running")
        : statuses.every((s) => s !== "running");
    };

    try {
      if (options?.signal?.aborted) {
        return { timedOut: false, cancelled: true, tasks: validIds.map(readFinalDetailSafe) };
      }
      if (isDone()) {
        return { timedOut: false, cancelled: false, tasks: validIds.map(readFinalDetailSafe) };
      }

      // 强制限制单次等待窗口 <= 150s，严格低于 Antigravity 宿主 180s MCP RPC 硬超时
      const limitMs = clampNumber(timeoutSec, 1, MAX_WAIT_TIMEOUT_SEC) * 1000;
      const result = await new Promise<{ timedOut: boolean; cancelled: boolean }>((resolveWait) => {
        let settled = false;

        const cleanup = () => {
          clearTimeout(timer);
          if (progressTimer) clearInterval(progressTimer);
          this.events.off("task_finished", onFinish);
          options?.signal?.removeEventListener("abort", onAbort);
        };

        const finish = (timedOut: boolean, cancelled: boolean) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolveWait({ timedOut, cancelled });
        };

        const onFinish = () => {
          try {
            if (isDone()) finish(false, false);
          } catch {
            finish(false, false);
          }
        };

        const onAbort = () => finish(false, true);

        const timer = setTimeout(() => finish(true, false), limitMs);
        timer.unref();

        let progressTimer: NodeJS.Timeout | undefined;
        if (options?.onProgress) {
          const intervalMs = options.progressIntervalMs ?? 12_000;
          progressTimer = setInterval(() => {
            try {
              const current = validIds.map(readStatusQuick);
              const doneCount = current.filter((t) => t.status !== "running").length;
              const runningBrief = current
                .filter((t) => t.status === "running")
                .map((t) => `${t.title}(S${t.step})`)
                .slice(0, 3)
                .join(", ");
              options.onProgress!(
                doneCount,
                validIds.length,
                `已完成 ${doneCount}/${validIds.length}${runningBrief ? ` · 运行中: ${runningBrief}` : ""}`,
              );
            } catch {
              // 忽略
            }
          }, intervalMs);
          progressTimer.unref();
        }

        this.events.on("task_finished", onFinish);
        options?.signal?.addEventListener("abort", onAbort, { once: true });
      });

      return {
        timedOut: result.timedOut,
        cancelled: result.cancelled,
        tasks: validIds.map(readFinalDetailSafe),
      };
    } finally {
      for (const id of validIds) {
        const next = (this.activeWaitRefs.get(id) ?? 1) - 1;
        if (next <= 0) this.activeWaitRefs.delete(id);
        else this.activeWaitRefs.set(id, next);
      }
    }
  }

  killTask(taskId: string): TaskSummary & { wasRunning?: boolean } {
    const record = this.tasks.get(taskId);
    if (!record) {
      throw new Error(`未找到任务: ${taskId}`);
    }
    const wasRunning = record.detail.status === "running";
    if (wasRunning) {
      this.terminateRecordAsync(record, "cancelled", "已手动终止");
    }
    return { ...this.toSummary(record.detail), wasRunning };
  }

  deleteTask(taskId: string): boolean {
    const record = this.tasks.get(taskId);
    if (!record) return false;
    if ((this.activeWaitRefs.get(taskId) ?? 0) > 0) {
      throw new Error("该任务正被主会话 dsh_wait 等待，请等待回收完成后再删除");
    }
    if (record.detail.status === "running") {
      this.terminateRecordAsync(record, "cancelled", "任务被删除并终止");
    }
    this.tasks.delete(taskId);
    safeRm(record.taskDir);
    safeRm(record.patchFile);
    return true;
  }

  clearFinished(cwdFilter?: string, conversationId?: string): number {
    // 破坏性批量删除严格校验：仅 undefined 表示不过滤，显式传入纯空白串报错拒绝，防误全删
    if (cwdFilter !== undefined && !cwdFilter.trim()) {
      throw new Error("cwd 筛选参数不能为空白字符串");
    }
    if (conversationId !== undefined && !conversationId.trim()) {
      throw new Error("conversation_id 筛选参数不能为空白字符串");
    }
    const normFilter = cwdFilter !== undefined ? normalizeCwdForCompare(cwdFilter, true) : null;
    const convFilter = parseOptionalConversationFilter(conversationId);
    let removed = 0;
    for (const [id, rec] of Array.from(this.tasks.entries())) {
      if (rec.detail.status !== "running" && (this.activeWaitRefs.get(id) ?? 0) === 0) {
        if (normFilter && normalizeCwdForCompare(rec.detail.cwd, false) !== normFilter) continue;
        if (!matchesConversationFilter(rec.detail, convFilter)) continue;
        if (this.deleteTask(id)) removed += 1;
      }
    }
    return removed;
  }

  listSummaries(limit = 50, cwdFilter?: string, conversationId?: string): TaskSummary[] {
    const normFilter = cwdFilter?.trim() ? normalizeCwdForCompare(cwdFilter, true) : null;
    const convFilter = parseOptionalConversationFilter(conversationId);
    // 先过滤、按「运行中置顶 → 最近活跃倒序」排序并截取 limit，再构建 summary
    return Array.from(this.tasks.values())
      .filter((r) => {
        if (normFilter && normalizeCwdForCompare(r.detail.cwd, false) !== normFilter) return false;
        if (!matchesConversationFilter(r.detail, convFilter)) return false;
        return true;
      })
      .sort((a, b) => compareTasksForList(a.detail, b.detail))
      .slice(0, limit)
      .map((r) => this.toSummary(r.detail));
  }

  getDetail(taskId: string): TaskDetail | undefined {
    const record = this.tasks.get(taskId);
    if (!record) return undefined;
    const base = record.detail;
    const resultFile = existsSync(record.resultFilePath) ? record.resultFilePath : undefined;

    // 1) 运行中任务：增量读取 zstd 日志与实时 NDJSON 状态合并（保留内部 deleted 墓碑）
    if (base.status === "running") {
      const inspected = base.sessionId
        ? inspectDshSession(base.cwd, base.sessionId, base.status)
        : null;
      return this.composeDetailWithInspected(
        base,
        Array.from(record.teamTaskMap.values()),
        inspected,
        resultFile,
      );
    }

    // 2) 已固化快照的历史任务：直接零 I/O 返回，防止后续同 session 续跑或清理 session 污染历史记录
    if (base.snapshotFinalized) {
      return {
        ...base,
        durationMs: computeDuration(base),
        resultFile,
      };
    }

    // 3) 兼容 v0.3/v0.4.0 升级前的旧历史记录：仅在没有更新任务复用该 sessionId 时做一次懒回填并固化
    if (base.sessionId) {
      const latestForSession = this.findLatestRecordBySessionId(base.sessionId);
      if (!latestForSession || latestForSession.detail.taskId === base.taskId) {
        const inspected = inspectDshSession(base.cwd, base.sessionId, base.status);
        this.applyInspectedSnapshotToDetail(record, inspected);
      }
      base.snapshotFinalized = true;
      this.persistMeta(record);
    }

    return {
      ...base,
      durationMs: computeDuration(base),
      resultFile,
    };
  }

  shutdownAll(): void {
    for (const record of this.tasks.values()) {
      if (record.detail.status === "running") {
        this.killProcessTree(record.child, true);
        this.finalizeTask(record, "cancelled", null, "MCP Server 退出，子任务已清理");
      }
    }
  }

  /**
   * 异步杀树并延后释放 runningSessionIds 直至子进程/taskkill 完成（带 2.5s 安全超时兜底），
   * 防止 Windows 上刚 kill 完立刻续跑同一 session_id 撞上未释放的会话写锁。
   */
  private terminateRecordAsync(
    record: TaskRecord,
    status: "cancelled" | "timed_out",
    reason: string,
  ): void {
    const child = record.child;
    const sidsToHold = [record.detail.sessionId, record.detail.parentSessionId].filter(
      (s): s is string => Boolean(s),
    );
    const holdLock = Boolean(child && child.pid && sidsToHold.length > 0);
    this.finalizeTask(record, status, null, reason, holdLock);

    if (!child || !child.pid) return;

    let released = false;
    const releaseLocks = () => {
      if (released) return;
      released = true;
      clearTimeout(fallbackTimer);
      for (const sid of sidsToHold) {
        // 仅当没有新的运行中任务持有该 sessionId 时才释放
        const stillRunning = Array.from(this.tasks.values()).some(
          (r) =>
            r.detail.status === "running" &&
            (r.detail.sessionId === sid || r.detail.parentSessionId === sid),
        );
        if (!stillRunning) this.runningSessionIds.delete(sid);
      }
    };

    const fallbackTimer = setTimeout(releaseLocks, 2_500);
    fallbackTimer.unref();
    if (child.exitCode !== null || child.signalCode !== null) {
      releaseLocks();
    } else {
      child.once("close", releaseLocks);
    }
    this.killProcessTree(child, false);
  }

  private buildPatchYaml(opts: {
    mode: WorkerMode;
    effort: ReasoningEffort;
    model: string;
    provider: string;
    inherited: DesktopInheritedConfig;
  }): string {
    const entries: Array<Record<string, unknown>> = [
      { id: "credentials", disabled: false },
      { id: "session-title-llm", disabled: true },
      { id: "session-projection-cache", disabled: true },
    ];

    // 仅当通过 DSH_BASE_URL 或 desktop/web 显式指定了网关时才覆写 baseURL，避免覆盖纯 CLI 用户自身的 headless/root 配置
    if (opts.inherited.explicitDeepseekBaseUrl) {
      entries.push({
        id: "llm-deepseek",
        name: "@deepseek-ai/dsh-llm-deepseek-api-key",
        config: { baseURL: opts.inherited.explicitDeepseekBaseUrl },
      });
    }

    const appendInheritedPatch = (id: string, patch?: InheritedPluginPatch) => {
      if (!patch) return;
      const entry: Record<string, unknown> = { id };
      if (patch.disabled !== undefined) entry.disabled = patch.disabled;
      if (patch.config) entry.config = patch.config;
      entries.push(entry);
    };

    appendInheritedPatch("session-log-deepseek", opts.inherited.sessionLogPatch);
    appendInheritedPatch("web-search-deepseek", opts.inherited.webSearchPatch);
    appendInheritedPatch("web-deepseek-api", opts.inherited.webDeepseekApiPatch);
    appendInheritedPatch("web", opts.inherited.webPatch);

    // 按 DSH_ALLOWED_MCPS 环境变量按需挂载外部 MCP（强制 toolLoading: on-demand）；若 headless 已有 mcp-manager 则覆写而非 insert
    if (Object.keys(opts.inherited.inheritedMcpServers).length > 0) {
      if (opts.inherited.headlessHasMcpManager) {
        entries.push({
          id: "mcp-manager",
          disabled: false,
          config: {
            servers: opts.inherited.inheritedMcpServers,
          },
        });
      } else {
        entries.push({
          insert: [
            {
              id: "mcp-manager",
              name: "@deepseek-ai/dsh-mcp-manager",
              inject: ["credentials"],
              config: {
                servers: opts.inherited.inheritedMcpServers,
              },
            },
          ],
        });
      }
    }

    if (opts.provider !== "deepseek-official") {
      const providerCfg = opts.inherited.piAiProviders[opts.provider];
      if (providerCfg) {
        entries.push({
          id: "llm-pi-ai",
          config: {
            providers: {
              [opts.provider]: providerCfg,
            },
          },
        });
      }
    }

    entries.push({
      id: "agent-default-model",
      config: {
        provider: opts.provider,
        model: opts.model,
        reasoningEffort: opts.effort,
      },
    });

    if (opts.mode === "solo") {
      entries.push(
        { id: "agent-team", disabled: true },
        { id: "tool-agent-team", disabled: true },
        { id: "tool-subagent", disabled: true },
        { id: "tool-subagent-fork", disabled: true },
        { id: "tool-subagent-control", disabled: true },
        { id: "subagent-spawn-in-process", disabled: true },
        { id: "subagent-fork-in-process", disabled: true },
        { id: "workflow-ptc", disabled: true },
        { id: "tool-workflow", disabled: true },
      );
    } else if (opts.mode === "subagent") {
      entries.push(
        { id: "agent-team", disabled: true },
        { id: "tool-agent-team", disabled: true },
      );
    } else {
      entries.push(
        { id: "agent-team", disabled: false, config: { defaultEnabled: true } },
        { id: "tool-agent-team", disabled: false },
      );
    }

    return `# Auto-generated by dsh-workers MCP server\n${YAML.stringify(entries, {
      customTags: [CORDIS_JS_TAG],
    })}`;
  }

  private handleNdjsonLine(record: TaskRecord, line: string): void {
    if (record.detail.status !== "running") return;

    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const detail = record.detail;
    const now = Date.now();
    const type = String(evt.type ?? "");
    detail.updatedAt = now;

    if (type === "error") {
      const msg = extractErrorText(evt) || "DSH 运行时错误";
      detail.error = msg;
      detail.lastActivity = `错误: ${compactOneLine(msg, 72)}`;
      pushTimeline(detail, {
        id: `err-${now}-${detail.timeline.length}`,
        ts: now,
        kind: "error",
        turn: detail.turn,
        step: detail.step,
        text: msg,
      });
      return;
    }

    if (type === "session") {
      if (typeof evt.sessionId === "string" && evt.sessionId) {
        detail.sessionId = evt.sessionId;
        this.runningSessionIds.add(evt.sessionId);
        this.persistMeta(record);
      }
      detail.lastActivity = "会话已建立";
      return;
    }

    if (type === "status") {
      const phase = String(evt.phase ?? "");
      if (typeof evt.turn === "number") detail.turn = evt.turn;
      if (typeof evt.step === "number") detail.step = evt.step;

      if (phase === "step_start") {
        detail.totalSteps = (detail.totalSteps ?? 0) + 1;
        detail.lastActivity = `第 ${detail.turn} 轮 · 第 ${detail.step} 步推理中…`;
      } else if (phase === "step_end" && evt.usage && typeof evt.usage === "object") {
        const u = evt.usage as Partial<TokenUsage>;
        const inp = Number(u.inputTokens ?? 0);
        const out = Number(u.outputTokens ?? 0);
        const reas = Number(u.reasoningTokens ?? 0);
        const cacheR = Number(u.cacheReadTokens ?? 0);
        const cacheW = Number(u.cacheWriteTokens ?? 0);
        const tot =
          u.totalTokens !== undefined && u.totalTokens !== null
            ? Number(u.totalTokens)
            : inp + out + cacheR + cacheW;

        detail.usage.inputTokens += inp;
        detail.usage.outputTokens += out;
        detail.usage.reasoningTokens += reas;
        detail.usage.cacheReadTokens += cacheR;
        detail.usage.cacheWriteTokens += cacheW;
        detail.usage.totalTokens += tot;
      } else if (phase === "turn_end" && evt.reason && typeof evt.reason === "object") {
        const reason = evt.reason as Record<string, unknown>;
        if (
          reason.kind === "error" ||
          reason.kind === "aborted" ||
          reason.kind === "interrupted"
        ) {
          const msg =
            extractErrorText(reason) ||
            (reason.kind === "interrupted" ? "会话被中断" : `执行终止 (${String(reason.kind)})`);
          detail.error = msg;
          detail.lastActivity = `异常: ${compactOneLine(msg, 72)}`;
        }
      }
      return;
    }

    if (type === "thinking") {
      const text = typeof evt.text === "string" ? evt.text.trim() : "";
      if (!text) return;
      detail.lastActivity = `思考中: ${compactOneLine(text, 72)}`;
      pushTimeline(detail, {
        id: `think-${now}-${detail.timeline.length}`,
        ts: now,
        kind: "thinking",
        turn: detail.turn,
        step: detail.step,
        text: truncate(text, 4000),
      });
      return;
    }

    if (type === "text") {
      const text = typeof evt.text === "string" ? evt.text.trim() : "";
      if (!text) return;
      detail.lastActivity = compactOneLine(text, 80);
      pushTimeline(detail, {
        id: `text-${now}-${detail.timeline.length}`,
        ts: now,
        kind: "text",
        turn: detail.turn,
        step: detail.step,
        text: truncate(text, 6000),
      });
      return;
    }

    if (type === "tool_call") {
      const callId = String(evt.callId ?? `call-${now}-${detail.toolCallsCount}`);
      const tool = String(evt.tool ?? "unknown");
      const inputObj = evt.input;
      detail.toolCallsCount += 1;
      detail.lastActivity = `调用工具: ${tool}`;

      const item: TimelineItem = {
        id: `${callId}-${detail.runCount ?? 1}`,
        ts: now,
        kind: "tool_call",
        turn: detail.turn,
        step: detail.step,
        callId,
        tool,
        inputPreview: formatPreview(inputObj, MAX_PREVIEW_CHARS),
        toolStatus: "running",
      };
      record.toolCallIndex.set(callId, item);
      record.pendingToolInputs.set(callId, { tool, input: inputObj });
      pushTimeline(detail, item);
      return;
    }

    if (type === "tool_result") {
      const callId = String(evt.callId ?? "");
      const status = String(evt.status ?? "completed") === "completed" ? "completed" : "error";
      const rawPayload = status === "error" && evt.error !== undefined ? evt.error : evt.result;
      const resultText =
        typeof rawPayload === "string"
          ? rawPayload
          : formatPreview(rawPayload, MAX_PREVIEW_CHARS);

      const item = record.toolCallIndex.get(callId);
      if (item) {
        item.toolStatus = status;
        item.resultPreview = truncate(resultText, MAX_PREVIEW_CHARS);
      }

      const pending = record.pendingToolInputs.get(callId);
      record.pendingToolInputs.delete(callId);

      if (status === "completed" && pending) {
        if (pending.tool.startsWith("team_task_")) {
          this.updateTeamBoard(record, typeof evt.result === "string" ? evt.result : resultText);
        }
        if (pending.tool === "subagent" || pending.tool === "subagent_fork") {
          this.registerSubagentFromResult(record, callId, pending.input, resultText, now);
        }
        this.trackChangedFiles(record, pending.tool, pending.input);
      }
      return;
    }

    if (type === "final") {
      if (typeof evt.sessionId === "string" && evt.sessionId) {
        detail.sessionId = evt.sessionId;
      }

      const reason =
        evt.reason && typeof evt.reason === "object"
          ? (evt.reason as Record<string, unknown>)
          : undefined;
      const reasonKind = String(reason?.kind ?? "completed");

      if (reasonKind === "error" || reasonKind === "aborted" || reasonKind === "interrupted") {
        const msg =
          extractErrorText(reason ?? evt) ||
          (reasonKind === "interrupted" ? "会话在本轮完成前中断" : `执行失败 (${reasonKind})`);
        detail.error = msg;
        detail.lastActivity = `失败: ${compactOneLine(msg, 72)}`;
        pushTimeline(detail, {
          id: `final-err-${now}`,
          ts: now,
          kind: "error",
          turn: detail.turn,
          step: detail.step,
          text: msg,
        });
        return;
      }

      const text = typeof evt.text === "string" ? evt.text : "";
      if (text) {
        detail.result = text;
        detail.resultPreview = truncate(text, 400);
        try {
          writeFileAtomicSync(record.resultFilePath, text);
        } catch {
          // 忽略
        }
      }
      detail.lastActivity = "已完成";
      return;
    }
  }

  private registerSubagentFromResult(
    record: TaskRecord,
    callId: string,
    inputObj: unknown,
    resultText: string,
    ts: number,
  ): void {
    const obj = inputObj && typeof inputObj === "object" ? (inputObj as Record<string, unknown>) : {};
    const startedMatch = resultText.match(/started\s+subagent\s+([^\s,;]+)/i);
    const name =
      startedMatch?.[1] ||
      (typeof obj.name === "string" && obj.name.trim()) ||
      `agent-${record.detail.subagents.length + 1}`;
    const description = typeof obj.description === "string" ? obj.description : undefined;
    const member: SubagentMember = { name, description, startedAt: ts, callId };
    record.detail.subagents.push(member);
    record.detail.subagentsCount = record.detail.subagents.length;
  }

  private updateTeamBoard(record: TaskRecord, rawResult: string): void {
    try {
      const parsed = JSON.parse(rawResult) as unknown;
      const incoming: TeamBoardTask[] = [];
      const collect = (entry: Record<string, unknown>) => {
        if (typeof entry.id !== "string") return;
        const status = String(entry.status ?? "pending");
        const owner =
          typeof entry.ownerName === "string" && entry.ownerName.trim()
            ? entry.ownerName.trim()
            : typeof entry.owner === "string" && entry.owner.trim()
              ? entry.owner.trim()
              : undefined;
        const ownerId =
          typeof entry.ownerId === "string" && entry.ownerId.trim()
            ? entry.ownerId.trim()
            : undefined;
        incoming.push({
          id: entry.id,
          subject: typeof entry.subject === "string" ? entry.subject : entry.id,
          status,
          owner,
          ownerId,
          revision: typeof entry.revision === "number" ? entry.revision : undefined,
          blockedBy: Array.isArray(entry.blockedBy) ? entry.blockedBy.map(String) : undefined,
        });
      };

      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === "object") collect(item as Record<string, unknown>);
        }
      } else if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.tasks)) {
          for (const item of obj.tasks) {
            if (item && typeof item === "object") collect(item as Record<string, unknown>);
          }
        } else {
          collect(obj);
        }
      }

      if (incoming.length === 0) return;
      // 内部 teamTaskMap 保留 deleted 墓碑以防乱序旧 revision 复活，仅对外展示时剔除 deleted
      const mergedWithTombstones = mergeTeamTaskLists(
        Array.from(record.teamTaskMap.values()),
        incoming,
        true,
      );
      record.teamTaskMap.clear();
      for (const t of mergedWithTombstones) record.teamTaskMap.set(t.id, t);
      const visible = mergedWithTombstones.filter((t) => t.status !== "deleted");
      record.detail.teamTasks = visible;
      record.detail.teamTasksCount = visible.length;
      record.detail.teamCompletedCount = visible.filter((t) => t.status === "completed").length;
    } catch {
      // 保留既有看板状态
    }
  }

  private trackChangedFiles(record: TaskRecord, tool: string, inputObj: unknown): void {
    if (!inputObj || typeof inputObj !== "object") return;
    const obj = inputObj as Record<string, unknown>;
    const normalizedTool = tool.toLowerCase();
    const candidates: string[] = [];

    if (
      normalizedTool === "edit" ||
      normalizedTool === "write" ||
      normalizedTool === "write_file" ||
      normalizedTool === "edit_file"
    ) {
      for (const key of ["file_path", "path", "target_file", "filePath"]) {
        if (typeof obj[key] === "string" && obj[key]) {
          candidates.push(String(obj[key]));
        }
      }
    } else if (normalizedTool === "apply_patch") {
      const patchText = String(obj.patch ?? obj.input ?? obj.diff ?? "");
      const regex = /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move\s+to):\s+(.+)$/gm;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(patchText)) !== null) {
        candidates.push(match[1].trim());
      }
    }

    for (const rawPath of candidates) {
      const absPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(record.detail.cwd, rawPath);
      record.changedFileSet.add(absPath);
    }
    if (candidates.length > 0) {
      record.detail.changedFiles = Array.from(record.changedFileSet);
    }
  }

  private finalizeTask(
    record: TaskRecord,
    status: TaskStatus,
    exitCode: number | null,
    error?: string,
    deferSessionRelease = false,
  ): void {
    if (record.detail.status !== "running") return;

    if (record.timer) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    if (record.rl) {
      try {
        record.rl.close();
      } catch {
        // 忽略
      }
      record.rl = undefined;
    }
    if (record.eventsStream) {
      try {
        record.eventsStream.end();
      } catch {
        // 忽略
      }
      record.eventsStream = undefined;
    }

    record.child = undefined;
    record.toolCallIndex.clear();
    record.pendingToolInputs.clear();

    const detail = record.detail;
    detail.childPid = undefined;
    detail.childPatchName = undefined;
    detail.ownerServerPid = undefined;
    if (!deferSessionRelease) {
      if (detail.sessionId) this.runningSessionIds.delete(detail.sessionId);
      if (detail.parentSessionId) this.runningSessionIds.delete(detail.parentSessionId);
    }

    const now = Date.now();
    detail.status = status;
    detail.endedAt = now;
    detail.updatedAt = now;
    detail.durationMs = computeDuration(detail);
    detail.exitCode = exitCode;

    if (status === "cancelled") {
      detail.error = error;
      detail.lastActivity = error ? compactOneLine(error, 72) : "已取消";
    } else if (status === "timed_out") {
      detail.error = error;
      detail.lastActivity = error ? compactOneLine(error, 72) : "已超时终止";
    } else if (error) {
      detail.error = error;
      detail.lastActivity = `失败: ${compactOneLine(error, 72)}`;
      // 仅在本次运行区间（最后一个 status 分隔符之后）去重，避免跨轮同错文案被误跳过
      let alreadyLogged = false;
      for (let i = detail.timeline.length - 1; i >= 0; i -= 1) {
        const item = detail.timeline[i];
        if (item.kind === "status") break;
        if (item.kind === "error" && item.text === error) {
          alreadyLogged = true;
          break;
        }
      }
      if (!alreadyLogged) {
        pushTimeline(detail, {
          id: `err-${detail.endedAt}`,
          ts: detail.endedAt,
          kind: "error",
          text: error,
        });
      }
    } else if (status === "completed") {
      if (!detail.result) {
        // 仅在本次运行区间（最后一个 status 分隔符之后）回退提取文本，防止串取前轮结果
        let lastText: string | undefined;
        for (let i = detail.timeline.length - 1; i >= 0; i -= 1) {
          const item = detail.timeline[i];
          if (item.kind === "status") break;
          if (item.kind === "text" && item.text) {
            lastText = item.text;
            break;
          }
        }
        if (lastText) {
          detail.result = lastText;
          detail.resultPreview = truncate(lastText, 400);
          try {
            writeFileAtomicSync(record.resultFilePath, lastText);
          } catch {
            // 忽略
          }
        }
      }
      detail.lastActivity = "已完成";
    }

    // 所有终态统一清理临时 YAML Patch 文件，避免长期残留
    safeRm(record.patchFile);

    // 终态固化一次完整 session 快照（拓扑/看板/遥测/队友改动文件），后续轮询零磁盘 I/O
    if (detail.sessionId) {
      const inspected = inspectDshSession(detail.cwd, detail.sessionId, status);
      this.applyInspectedSnapshotToDetail(record, inspected);
      for (const f of detail.changedFiles) record.changedFileSet.add(f);
    }
    detail.snapshotFinalized = true;

    this.persistMeta(record);
    this.pruneOldFinishedTasks();
    this.events.emit("task_finished", detail.taskId);
  }

  private applyInspectedSnapshotToDetail(
    record: TaskRecord,
    inspected: ReturnType<typeof inspectDshSession>,
  ): void {
    if (!inspected) return;
    const detail = record.detail;
    const mergedWithTombstones = mergeTeamTaskLists(
      Array.from(record.teamTaskMap.values()),
      inspected.teamTasks,
      true,
    );
    record.teamTaskMap.clear();
    for (const t of mergedWithTombstones) record.teamTaskMap.set(t.id, t);
    const mergedTeamTasks = mergedWithTombstones.filter((t) => t.status !== "deleted");

    const mergedChangedFiles = Array.from(
      new Set([...detail.changedFiles, ...inspected.changedFiles]),
    );
    detail.teamTasks = mergedTeamTasks;
    detail.teamTasksCount = mergedTeamTasks.length;
    detail.teamCompletedCount = mergedTeamTasks.filter((t) => t.status === "completed").length;
    detail.changedFiles = mergedChangedFiles;
    detail.agentTree = inspected.agentTree;
    detail.subagentsCount = Math.max(
      detail.subagentsCount,
      Math.max(0, inspected.agentTree.length - 1),
    );
    detail.telemetry = inspected.telemetry;
    detail.turn = Math.max(detail.turn, inspected.telemetry.turns);
    detail.totalSteps = Math.max(detail.totalSteps ?? 0, inspected.telemetry.steps);
    if (inspected.agentTree[0]) {
      detail.step = inspected.agentTree[0].step;
    }
  }

  private composeDetailWithInspected(
    base: TaskDetail,
    baseTasksWithTombstones: TeamBoardTask[],
    inspected: ReturnType<typeof inspectDshSession>,
    resultFile?: string,
  ): TaskDetail {
    const mergedTeamTasks = inspected
      ? mergeTeamTaskLists(baseTasksWithTombstones, inspected.teamTasks, false)
      : base.teamTasks;
    const mergedChangedFiles = inspected
      ? Array.from(new Set([...base.changedFiles, ...inspected.changedFiles]))
      : base.changedFiles;
    const agentTree: AgentTreeNode[] = inspected?.agentTree ?? base.agentTree ?? [];
    const teamCompletedCount = mergedTeamTasks.filter((t) => t.status === "completed").length;
    const totalSteps = Math.max(
      base.totalSteps ?? base.step,
      inspected?.telemetry.steps ?? 0,
    );

    return {
      ...base,
      durationMs: computeDuration(base),
      resultFile,
      turn: Math.max(base.turn, inspected?.telemetry.turns ?? 0),
      step: inspected?.agentTree[0]?.step ?? base.step,
      totalSteps,
      teamTasks: mergedTeamTasks,
      teamTasksCount: mergedTeamTasks.length,
      teamCompletedCount,
      subagentsCount: Math.max(base.subagentsCount, Math.max(0, agentTree.length - 1)),
      changedFiles: mergedChangedFiles,
      agentTree,
      telemetry: inspected?.telemetry ?? base.telemetry,
    };
  }

  private killProcessTree(
    child: ChildProcess | undefined,
    sync: boolean,
    onDone?: () => void,
  ): void {
    if (!child || !child.pid) {
      onDone?.();
      return;
    }
    if (process.platform === "win32") {
      if (sync) {
        try {
          spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 3000,
          });
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // 忽略
          }
        }
        onDone?.();
      } else {
        try {
          const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          killer.once("close", () => onDone?.());
          killer.once("error", () => {
            try {
              child.kill("SIGKILL");
            } catch {
              // 忽略
            }
            onDone?.();
          });
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // 忽略
          }
          onDone?.();
        }
      }
    } else {
      const pid = child.pid;
      try {
        process.kill(-pid, sync ? "SIGKILL" : "SIGTERM");
      } catch {
        try {
          child.kill(sync ? "SIGKILL" : "SIGTERM");
        } catch {
          // 忽略
        }
      }
      if (!sync) {
        const escalate = setTimeout(() => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // 进程组已退出
          }
          onDone?.();
        }, 2000);
        escalate.unref();
      } else {
        onDone?.();
      }
    }
  }

  private persistMeta(record: TaskRecord): void {
    try {
      const metaPath = join(record.taskDir, "meta.json");
      writeFileAtomicSync(metaPath, JSON.stringify(record.detail, null, 2));
    } catch {
      // 忽略
    }
  }

  private pruneOldFinishedTasks(): void {
    const finished = Array.from(this.tasks.values())
      .filter(
        (r) =>
          r.detail.status !== "running" &&
          (this.activeWaitRefs.get(r.detail.taskId) ?? 0) === 0,
      )
      .sort(
        (a, b) =>
          (b.detail.updatedAt ?? b.detail.startedAt) - (a.detail.updatedAt ?? a.detail.startedAt),
      );

    if (finished.length <= MAX_RETAINED_FINISHED) return;
    for (const stale of finished.slice(MAX_RETAINED_FINISHED)) {
      this.tasks.delete(stale.detail.taskId);
      safeRm(stale.taskDir);
      safeRm(stale.patchFile);
    }
  }

  private findLatestRecordBySessionId(sessionId: string): TaskRecord | undefined {
    let latest: TaskRecord | undefined;
    for (const rec of this.tasks.values()) {
      if (rec.detail.sessionId === sessionId) {
        const curTs = rec.detail.updatedAt ?? rec.detail.startedAt;
        const bestTs = latest ? (latest.detail.updatedAt ?? latest.detail.startedAt) : -1;
        if (!latest || curTs > bestTs) {
          latest = rec;
        }
      }
    }
    return latest;
  }

  private loadPersistedTasks(): void {
    try {
      const dirs = readdirSync(this.tasksRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);

      const loaded: Array<{ parsed: TaskDetail; taskDir: string; dirty: boolean }> = [];

      for (const dirName of dirs) {
        const taskDir = join(this.tasksRoot, dirName);
        const metaPath = join(taskDir, "meta.json");
        if (!existsSync(metaPath)) continue;
        try {
          const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as TaskDetail;
          if (!parsed.taskId) continue;
          parsed.usage = {
            inputTokens: Number(parsed.usage?.inputTokens ?? 0),
            outputTokens: Number(parsed.usage?.outputTokens ?? 0),
            reasoningTokens: Number(parsed.usage?.reasoningTokens ?? 0),
            cacheReadTokens: Number(parsed.usage?.cacheReadTokens ?? 0),
            cacheWriteTokens: Number(parsed.usage?.cacheWriteTokens ?? 0),
            totalTokens: Number(parsed.usage?.totalTokens ?? 0),
          };
          parsed.agentTree = Array.isArray(parsed.agentTree) ? parsed.agentTree : [];
          parsed.updatedAt = parsed.updatedAt ?? parsed.endedAt ?? parsed.startedAt;
          parsed.runCount = parsed.runCount ?? 1;

          let dirty = false;
          // 净化持久化数据中可能损坏的 conversationId 与历史 fallback 标题
          if (parsed.conversationId !== undefined) {
            const cleanCid = normalizeConversationId(parsed.conversationId);
            if (cleanCid !== parsed.conversationId) {
              parsed.conversationId = cleanCid;
              dirty = true;
            }
          }
          if (
            parsed.conversationTitle &&
            (!parsed.conversationId || /^对话 [A-Za-z0-9._-]{1,8}$/.test(parsed.conversationTitle))
          ) {
            parsed.conversationTitle = undefined;
            dirty = true;
          }
          if (parsed.status === "running") {
            // 多实例保护：仅当原属 MCP Server 进程已退出时才将其标记中断，避免误杀另一活跃实例的运行中任务
            const ownerAlive =
              typeof parsed.ownerServerPid === "number" &&
              parsed.ownerServerPid > 0 &&
              parsed.ownerServerPid !== process.pid &&
              isPidAlive(parsed.ownerServerPid);

            if (!ownerAlive) {
              let killedOrphan = false;
              if (
                typeof parsed.childPid === "number" &&
                parsed.childPid > 0 &&
                typeof parsed.childPatchName === "string" &&
                parsed.childPatchName
              ) {
                killedOrphan = tryKillOrphanDshPid(parsed.childPid, parsed.childPatchName);
              }
              parsed.childPid = undefined;
              parsed.childPatchName = undefined;
              parsed.ownerServerPid = undefined;
              parsed.status = "cancelled";
              parsed.endedAt = parsed.endedAt ?? Date.now();
              parsed.updatedAt = parsed.endedAt;
              parsed.durationMs = computeDuration(parsed);
              parsed.error =
                parsed.error ||
                (killedOrphan
                  ? "服务重启：已清理遗留孤儿 DSH 进程并释放会话锁"
                  : "服务重启导致前次任务中断");
              parsed.lastActivity = killedOrphan ? "已中断（已清理孤儿进程）" : "已中断（服务重启）";
              dirty = true;
            }
          } else if (
            parsed.childPid !== undefined ||
            parsed.childPatchName !== undefined ||
            parsed.ownerServerPid !== undefined
          ) {
            parsed.childPid = undefined;
            parsed.childPatchName = undefined;
            parsed.ownerServerPid = undefined;
            dirty = true;
          }

          loaded.push({ parsed, taskDir, dirty });
        } catch {
          // 跳过损坏的单条记录
        }
      }

      // 多实例保护：存活实例的 running 任务一律豁免淘汰配额，仅对已结束任务按 updatedAt 倒序保留最新 MAX_RETAINED_FINISHED 条
      const runningLoaded = loaded.filter((x) => x.parsed.status === "running");
      const finishedLoaded = loaded.filter((x) => x.parsed.status !== "running");
      finishedLoaded.sort(
        (a, b) =>
          (b.parsed.updatedAt ?? b.parsed.startedAt) - (a.parsed.updatedAt ?? a.parsed.startedAt),
      );

      for (const stale of finishedLoaded.slice(MAX_RETAINED_FINISHED)) {
        safeRm(stale.taskDir);
        safeRm(join(this.patchesRoot, `${stale.parsed.taskId}.yml`));
      }

      const activePatchNames = new Set<string>();
      for (const item of [...runningLoaded, ...finishedLoaded.slice(0, MAX_RETAINED_FINISHED)]) {
        const { parsed, taskDir, dirty } = item;
        const patchFile = join(this.patchesRoot, `${parsed.taskId}.yml`);
        if (parsed.status === "running" && parsed.childPatchName) {
          activePatchNames.add(parsed.childPatchName);
        } else {
          // 清理非运行任务的临时 patch 文件
          safeRm(patchFile);
        }

        const record: TaskRecord = {
          detail: parsed,
          patchFile,
          taskDir,
          promptFile: join(taskDir, "prompt.md"),
          eventsFile: join(taskDir, "events.jsonl"),
          resultFilePath: join(taskDir, "result.md"),
          currentRunStderr: "",
          toolCallIndex: new Map(),
          pendingToolInputs: new Map(),
          teamTaskMap: new Map((parsed.teamTasks ?? []).map((t) => [t.id, t])),
          changedFileSet: new Set(parsed.changedFiles ?? []),
        };
        this.tasks.set(parsed.taskId, record);
        if (dirty) {
          this.persistMeta(record);
        }
      }

      // 一次性反查本地最近顶层主对话 transcript，为尚未检查的历史任务自动补齐所属 AGY 对话归属；
      // 检查过的无归属记录打上 attributionChecked 标记，避免手动发起任务导致每次重启重复全量扫描
      try {
        const uncheckedMissing = Array.from(this.tasks.values()).filter(
          (r) => !r.detail.conversationId && !r.detail.attributionChecked,
        );
        if (uncheckedMissing.length > 0) {
          const backfilled = backfillConversationAttribution(
            uncheckedMissing.map((r) => ({
              taskId: r.detail.taskId,
              sessionId: r.detail.sessionId,
              conversationId: r.detail.conversationId,
              conversationTitle: r.detail.conversationTitle,
              attributionChecked: r.detail.attributionChecked,
            })),
          );
          const matchedMap = new Map(backfilled.map((h) => [h.taskId, h]));
          for (const rec of uncheckedMissing) {
            const hit = matchedMap.get(rec.detail.taskId);
            if (hit) {
              rec.detail.conversationId = hit.conversationId;
              rec.detail.conversationTitle = hit.conversationTitle;
            }
            rec.detail.attributionChecked = true;
            this.persistMeta(rec);
          }
        }
      } catch {
        // 历史反查为纯增强逻辑，失败静默忽略
      }

      // 清理已无对应运行任务的残留临时 patch 文件（跳过多实例中存活 running 任务正在使用的 patch）
      try {
        for (const pFile of readdirSync(this.patchesRoot)) {
          if (pFile.endsWith(".yml") && !activePatchNames.has(pFile)) {
            safeRm(join(this.patchesRoot, pFile));
          }
        }
      } catch {
        // 忽略
      }
    } catch {
      // 忽略
    }
  }

  private toSummary(detail: TaskDetail): TaskSummary {
    const rec = this.tasks.get(detail.taskId);
    const resultFile = rec && existsSync(rec.resultFilePath) ? rec.resultFilePath : undefined;

    // 仅对运行中的任务增量解析 zstd 日志；历史任务直接零 I/O 使用已固化快照，杜绝轮询 I/O 风暴
    const inspected =
      detail.status === "running" && detail.sessionId
        ? inspectDshSession(detail.cwd, detail.sessionId, detail.status)
        : null;

    const mergedTeamTasks = inspected
      ? mergeTeamTaskLists(
          rec ? Array.from(rec.teamTaskMap.values()) : detail.teamTasks,
          inspected.teamTasks,
          false,
        )
      : detail.teamTasks;
    const mergedChangedFiles = inspected
      ? Array.from(new Set([...detail.changedFiles, ...inspected.changedFiles]))
      : detail.changedFiles;
    const totalAgents = inspected?.agentTree.length ?? detail.agentTree.length;
    const telemetry = inspected?.telemetry ?? detail.telemetry;

    return {
      taskId: detail.taskId,
      title: detail.title,
      cwd: detail.cwd,
      conversationId: detail.conversationId,
      conversationTitle:
        detail.conversationTitle ??
        (detail.conversationId ? resolveConversationTitle(detail.conversationId) : undefined),
      mode: detail.mode,
      effort: detail.effort,
      permission: detail.permission,
      model: detail.model,
      provider: detail.provider,
      status: detail.status,
      startedAt: detail.startedAt,
      updatedAt: detail.updatedAt ?? detail.startedAt,
      endedAt: detail.endedAt,
      durationMs: computeDuration(detail),
      runCount: detail.runCount ?? 1,
      exitCode: detail.exitCode,
      sessionId: detail.sessionId,
      parentSessionId: detail.parentSessionId,
      turn: Math.max(detail.turn, telemetry?.turns ?? 0),
      step: inspected?.agentTree[0]?.step ?? detail.step,
      totalSteps: Math.max(detail.totalSteps ?? detail.step, telemetry?.steps ?? 0),
      toolCallsCount: detail.toolCallsCount,
      lastActivity: detail.lastActivity,
      usage: { ...detail.usage },
      teamTasksCount: mergedTeamTasks.length,
      teamCompletedCount: mergedTeamTasks.filter((t) => t.status === "completed").length,
      subagentsCount: Math.max(detail.subagentsCount, Math.max(0, totalAgents - 1)),
      changedFiles: mergedChangedFiles,
      changedFilesTotal: mergedChangedFiles.length,
      resultPreview: detail.resultPreview,
      error: detail.error,
      resultFile,
      telemetry,
    };
  }
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt === 3 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) {
          throw err;
        }
      }
    }
  } catch (err) {
    safeRm(tmpPath);
    throw err;
  }
}

function safeRm(targetPath: string): void {
  try {
    rmSync(targetPath, { recursive: true, force: true });
  } catch {
    // 忽略
  }
}

function extractErrorText(obj: Record<string, unknown>): string | undefined {
  if (typeof obj.message === "string" && obj.message.trim()) {
    const code = typeof obj.code === "string" && obj.code ? `[${obj.code}] ` : "";
    return `${code}${obj.message.trim()}`;
  }
  if (obj.error && typeof obj.error === "object") {
    return extractErrorText(obj.error as Record<string, unknown>);
  }
  if (typeof obj.error === "string" && obj.error.trim()) {
    return obj.error.trim();
  }
  return undefined;
}

function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
}

function computeDuration(detail: TaskDetail): number {
  const base = detail.priorDurationMs ?? 0;
  const runStart = detail.runStartedAt ?? detail.startedAt;
  if (detail.endedAt) return Math.max(base, base + Math.max(0, detail.endedAt - runStart));
  return Math.max(base, base + Math.max(0, Date.now() - runStart));
}

function pushTimeline(detail: TaskDetail, item: TimelineItem): void {
  detail.timeline.push(item);
  if (detail.timeline.length > MAX_TIMELINE_ITEMS) {
    detail.timeline.splice(0, detail.timeline.length - MAX_TIMELINE_ITEMS);
  }
}

function inferTitle(task: string): string {
  const firstLine = task
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.length > 0);
  return firstLine ? truncate(firstLine, 48) : "DSH 任务";
}

function compactOneLine(text: string, maxLen: number): string {
  return truncate(text.replace(/\s+/g, " ").trim(), maxLen);
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}…`;
}

function tailAppend(existing: string, chunk: string, maxLen: number): string {
  const combined = existing + chunk;
  return combined.length <= maxLen ? combined : combined.slice(combined.length - maxLen);
}

function formatPreview(val: unknown, maxLen: number): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return truncate(val, maxLen);
  try {
    return truncate(JSON.stringify(val), maxLen);
  } catch {
    return truncate(String(val), maxLen);
  }
}

function extractStderrError(stderr: string): string | undefined {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const explicit = [...lines].reverse().find((l) => /error|missing_credential|failed|dsh:/i.test(l));
  return explicit ? truncate(explicit, 240) : lines[lines.length - 1];
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 严格校验命令行精确包含本任务 patch 文件名及 headless 标记后才清理崩溃遗留的 DSH 孤儿进程。
 * 绝不凭裸映像名（如 node.exe / DeepSeek Harness.exe）误杀宿主进程、DSH Desktop 或其他无关服务。
 */
function tryKillOrphanDshPid(pid: number, patchName: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !patchName) return false;
  const expectedToken = patchName.toLowerCase();
  try {
    if (process.platform === "win32") {
      const probe = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`,
        ],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 3_000,
        },
      );
      if (probe.status !== 0) return false;
      const cmdline = (probe.stdout || "").trim().toLowerCase();
      if (!cmdline) return false;
      const isExactWorker =
        cmdline.includes("--profile") &&
        cmdline.includes("headless") &&
        cmdline.includes(expectedToken);
      if (!isExactWorker) return false;

      const killRes = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 3_000,
      });
      return killRes.status === 0;
    }

    // POSIX: 校验存活且完整命令行精确包含 --profile headless 与本任务 patch 文件名
    process.kill(pid, 0);
    const ps = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 2_000,
    });
    if (ps.status !== 0) return false;
    const cmdline = (ps.stdout || "").trim().toLowerCase();
    if (
      !cmdline.includes("--profile") ||
      !cmdline.includes("headless") ||
      !cmdline.includes(expectedToken)
    ) {
      return false;
    }
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      process.kill(pid, "SIGTERM");
    }
    return true;
  } catch {
    return false;
  }
}

function clampNumber(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, val));
}
