import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { TaskDetail } from "./types.js";

const MAX_SINGLE_RESULT_CHARS = 8_000;
const MAX_TOTAL_RESULT_CHARS = 24_000;
const MAX_WATCH_PAYLOAD_BYTES = 200 * 1024;
const MAX_CHANGED_FILES = 50;
const MAX_PATH_CHARS = 260;
const FALLBACK_CHECK_MS = 1_500;
// 必须以字母或数字开头，彻底禁止 "." / ".." 路径穿越绕过
const SAFE_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

interface CliOptions {
  dataDir: string;
  mode: "all" | "any";
  timeoutSec: number;
  taskIds: string[];
}

function parseArgs(argv: string[]): CliOptions {
  let dataDir = resolve(homedir(), ".gemini", "antigravity", "plugin-data", "dsh-workers");
  let mode: "all" | "any" = "all";
  let timeoutSec = 0;
  const taskIds: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = resolve(argv[++i]);
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = resolve(arg.slice("--data-dir=".length));
    } else if (arg === "--mode" && argv[i + 1]) {
      const m = argv[++i];
      if (m === "all" || m === "any") mode = m;
    } else if (arg.startsWith("--mode=")) {
      const m = arg.slice("--mode=".length);
      if (m === "all" || m === "any") mode = m;
    } else if (arg === "--timeout" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) timeoutSec = Math.floor(n);
    } else if (arg.startsWith("--timeout=")) {
      const n = Number(arg.slice("--timeout=".length));
      if (Number.isFinite(n) && n >= 0) timeoutSec = Math.floor(n);
    } else if (!arg.startsWith("-")) {
      if (arg === "." || arg === ".." || !SAFE_TASK_ID_RE.test(arg)) {
        process.stderr.write(`非法 task_id: ${arg}\n`);
        process.exit(2);
      }
      if (!taskIds.includes(arg)) taskIds.push(arg);
    }
  }

  if (taskIds.length === 0) {
    process.stderr.write(
      "用法: node watch.mjs --data-dir <dir> [--mode all|any] [--timeout sec] <task_id...>\n",
    );
    process.exit(2);
  }

  return { dataDir, mode, timeoutSec, taskIds };
}

function readTaskMetaSafe(
  tasksRoot: string,
  taskId: string,
): { state: "ready"; detail: TaskDetail; resultFile?: string } | { state: "missing" } | { state: "transient" } {
  const normalizedRoot = resolve(tasksRoot);
  const taskDir = resolve(normalizedRoot, taskId);
  if (!taskDir.startsWith(`${normalizedRoot}${sep}`)) {
    return { state: "missing" };
  }
  const metaPath = join(taskDir, "meta.json");
  if (!existsSync(taskDir)) {
    return { state: "missing" };
  }
  if (!existsSync(metaPath)) {
    return { state: "transient" };
  }
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as TaskDetail;
    const rf = join(taskDir, "result.md");
    return {
      state: "ready",
      detail: parsed,
      resultFile: existsSync(rf) ? rf : undefined,
    };
  } catch {
    // 原子重命名或写入瞬间可能短暂读取失败，等待下一次回调重试
    return { state: "transient" };
  }
}

function computeLiveDurationSec(d: TaskDetail): number {
  const base = d.priorDurationMs ?? 0;
  const runStart = d.runStartedAt ?? d.startedAt ?? 0;
  let ms = d.durationMs ?? 0;
  if (runStart > 0) {
    ms = d.endedAt
      ? Math.max(base, base + Math.max(0, d.endedAt - runStart))
      : Math.max(base, base + Math.max(0, Date.now() - runStart));
  }
  return Number((ms / 1000).toFixed(1));
}

function formatSummaryJson(
  tasksRoot: string,
  taskIds: string[],
  timedOut: boolean,
): string {
  const count = Math.max(1, taskIds.length);
  const perTaskBudget = Math.min(
    MAX_SINGLE_RESULT_CHARS,
    Math.floor(MAX_TOTAL_RESULT_CHARS / count),
  );
  const maxFiles = Math.min(MAX_CHANGED_FILES, Math.floor(200 / count));

  let tasks: Array<Record<string, unknown>> = taskIds.map((id) => {
    const res = readTaskMetaSafe(tasksRoot, id);
    if (res.state !== "ready") {
      return {
        task_id: id,
        status: res.state === "missing" ? "cancelled" : "running",
        error: res.state === "missing" ? "任务目录已被删除或不存在" : undefined,
      };
    }
    const d = res.detail;
    const fullResult = d.result ?? "";
    const truncated = perTaskBudget > 0 ? fullResult.length > perTaskBudget : fullResult.length > 0;
    const files = Array.isArray(d.changedFiles) ? d.changedFiles : [];
    const clippedFiles = files
      .slice(0, maxFiles)
      .map((p) => (p.length > MAX_PATH_CHARS ? `${p.slice(0, MAX_PATH_CHARS)}…` : p));
    return {
      task_id: d.taskId,
      title: (d.title ?? "").slice(0, 120),
      status: d.status,
      run_count: d.runCount,
      mode: d.mode,
      effort: d.effort,
      duration_sec: computeLiveDurationSec(d),
      session_id: d.sessionId,
      tool_calls: d.toolCallsCount,
      telemetry: d.telemetry,
      team_tasks:
        d.teamTasksCount > 0 ? `${d.teamCompletedCount}/${d.teamTasksCount}` : undefined,
      changed_files: clippedFiles,
      changed_files_total: files.length > clippedFiles.length ? files.length : undefined,
      error: d.error?.slice(0, 1_000),
      result_file: res.resultFile,
      result_total_chars: fullResult.length || undefined,
      result_truncated: truncated || undefined,
      result:
        perTaskBudget <= 0
          ? fullResult
            ? `[多任务批量压缩，完整内容见 ${res.resultFile ?? `dsh_status(task_id="${d.taskId}")`}]`
            : undefined
          : truncated
            ? `${fullResult.slice(0, perTaskBudget)}\n\n[结果已截断，完整内容见 ${res.resultFile ?? `dsh_status(task_id="${d.taskId}")`}]`
            : fullResult || undefined,
      last_activity: d.status === "running" ? d.lastActivity?.slice(0, 160) : undefined,
    };
  });

  const shrinkSteps: Array<() => void> = [
    () => {
      tasks = tasks.map((t) => ({
        ...t,
        changed_files: Array.isArray(t.changed_files) ? t.changed_files.slice(0, 5) : undefined,
        error: typeof t.error === "string" ? t.error.slice(0, 300) : undefined,
        result:
          typeof t.result === "string"
            ? `${t.result.slice(0, 300)}… [载荷超限已压缩，请用 dsh_status 分页]`
            : undefined,
      }));
    },
    () => {
      tasks = tasks.map((t) => ({
        task_id: t.task_id,
        title: typeof t.title === "string" ? t.title.slice(0, 60) : undefined,
        status: t.status,
        session_id: t.session_id,
        duration_sec: t.duration_sec,
        result_file: t.result_file,
        error: typeof t.error === "string" ? t.error.slice(0, 120) : undefined,
      }));
    },
  ];

  let json = JSON.stringify({ timed_out: timedOut, tasks }, null, 2);
  for (const shrink of shrinkSteps) {
    if (Buffer.byteLength(json, "utf8") <= MAX_WATCH_PAYLOAD_BYTES) break;
    shrink();
    json = JSON.stringify({ timed_out: timedOut, tasks }, null, 2);
  }
  return json;
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const tasksRoot = join(opts.dataDir, "tasks");

  const watchers: FSWatcher[] = [];
  let fallbackTimer: NodeJS.Timeout | undefined;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let debounceTimer: NodeJS.Timeout | undefined;
  let finished = false;

  const cleanup = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (fallbackTimer) clearInterval(fallbackTimer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // 忽略
      }
    }
  };

  const emitAndExit = (timedOut: boolean, exitCode = 0) => {
    if (finished) return;
    finished = true;
    cleanup();
    const jsonText = formatSummaryJson(tasksRoot, opts.taskIds, timedOut);
    // 等待管道 stdout 完整排空再退出，防止大载荷在 pipe 模式下被同步 process.exit 截断
    process.stdout.on("error", () => {
      process.exit(exitCode);
    });
    process.stdout.write(`${jsonText}\n`, () => {
      process.exit(exitCode);
    });
  };

  const checkAll = () => {
    if (finished) return;
    const states = opts.taskIds.map((id) => {
      const res = readTaskMetaSafe(tasksRoot, id);
      if (res.state === "missing") return "missing";
      if (res.state === "transient") return "running";
      return res.detail.status;
    });

    const isDone =
      opts.mode === "any"
        ? states.some((s) => s !== "running")
        : states.every((s) => s !== "running");

    if (isDone) {
      emitAndExit(false, 0);
    }
  };

  const scheduleCheck = () => {
    if (finished) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(checkAll, 80);
  };

  // 先立即检查一次（任务可能在启动 watch 前就已完成）
  checkAll();
  if (finished) return;

  for (const id of opts.taskIds) {
    const dir = join(tasksRoot, id);
    if (!existsSync(dir)) continue;
    try {
      const watcher = watch(dir, { persistent: true }, () => scheduleCheck());
      watcher.on("error", () => {});
      watchers.push(watcher);
    } catch {
      // 兜底定时器仍会覆盖
    }
  }

  fallbackTimer = setInterval(checkAll, FALLBACK_CHECK_MS);

  if (opts.timeoutSec > 0) {
    timeoutTimer = setTimeout(() => emitAndExit(true, 0), opts.timeoutSec * 1000);
  }

  const onSignal = () => {
    cleanup();
    process.exit(130);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

main();
