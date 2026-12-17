import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const UNASSIGNED_CONVERSATION_ID = "__unassigned__";

const SAFE_CONV_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const TASK_ID_IN_LOG_RE = /\\?"task_id\\?"\s*:\s*\\?"(dsh-[A-Za-z0-9._-]+)\\?"/g;
const SESSION_ID_IN_LOG_RE = /\\?"session_id\\?"\s*:\s*\\?"(session-[A-Za-z0-9._-]+)\\?"/g;
const CREATED_AT_IN_LINE_RE = /"created_at"\s*:\s*"([^"]+)"/;
const MAX_TITLE_CACHE_ENTRIES = 200;
const NEGATIVE_TITLE_TTL_MS = 60_000;
const HEADER_READ_BYTES = 4096;
const MAX_BACKFILL_MAIN_CONVS = 25;
const MAX_BACKFILL_DIR_PROBES = 300;
const MAX_BACKFILL_LOG_BYTES = 12 * 1024 * 1024;

interface TitleCacheEntry {
  title?: string;
  mtimeMs: number;
  checkedAt: number;
}

const titleCache = new Map<string, TitleCacheEntry>();

function resolveBrainDir(): string {
  const envOverride = process.env.ANTIGRAVITY_BRAIN_DIR?.trim();
  if (envOverride) return resolve(envOverride);
  return join(homedir(), ".gemini", "antigravity", "brain");
}

/**
 * 校验并规范化外部传入的 Antigravity Conversation ID，杜绝路径穿越与非法字符。
 * 保留字 UNASSIGNED_CONVERSATION_ID 仅作筛选哨兵，不视为真实对话 ID。
 */
export function normalizeConversationId(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === UNASSIGNED_CONVERSATION_ID) return undefined;
  if (trimmed === "." || trimmed === ".." || trimmed.startsWith("-")) return undefined;
  if (!SAFE_CONV_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * 校验用于列表筛选的 conversation_id（允许哨兵值 UNASSIGNED_CONVERSATION_ID 表示「手动发起/未归属」）。
 */
export function normalizeConversationFilter(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === UNASSIGNED_CONVERSATION_ID) return UNASSIGNED_CONVERSATION_ID;
  return normalizeConversationId(trimmed);
}

export function sanitizeConversationTitle(raw?: string, maxChars = 40): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  const chars = Array.from(cleaned);
  return chars.length <= maxChars ? cleaned : `${chars.slice(0, maxChars).join("")}…`;
}

function unescapeTruncatedJsonText(raw: string): string {
  return raw
    .replace(/\\r\\n|\\n|\\r|\\t/g, " ")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function extractPromptTitleFromFirstLine(firstLine: string): string | undefined {
  let content = "";
  let fromTruncatedRaw = false;

  try {
    const parsed = JSON.parse(firstLine) as Record<string, unknown>;
    if (parsed.source === "SYSTEM" || parsed.type === "SYSTEM_MESSAGE") return undefined;
    if (typeof parsed.content === "string") content = parsed.content;
  } catch {
    // 首行超 4KB 被截断时，从截断文本里跳过系统消息并仅提取 "content":" 后的值部分
    if (/"source"\s*:\s*"SYSTEM"/.test(firstLine) || /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(firstLine)) {
      return undefined;
    }
    const valMatch = firstLine.match(/"content"\s*:\s*"([\s\S]*)$/);
    if (valMatch && valMatch[1]) {
      content = valMatch[1];
      fromTruncatedRaw = true;
    }
  }

  if (!content) return undefined;
  const reqMatch = content.match(/<USER_REQUEST>(?:\\n|\s)*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i);
  let text = reqMatch ? reqMatch[1] : content;
  // 仅截断的原始 JSON 文本才做反转义，避免破坏正常已解析字符串中的 Windows 路径（如 C:\repo\new\test）
  if (fromTruncatedRaw) {
    text = unescapeTruncatedJsonText(text);
  }
  text = text
    .replace(/@\[[^\]]+\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  return sanitizeConversationTitle(text, 28);
}

function readTranscriptFirstLine(logPath: string): string | undefined {
  let fd: number | null = null;
  try {
    fd = openSync(logPath, "r");
    const buf = Buffer.alloc(HEADER_READ_BYTES);
    const bytesRead = readSync(fd, buf, 0, HEADER_READ_BYTES, 0);
    if (bytesRead <= 0) return undefined;
    const head = buf.toString("utf8", 0, bytesRead);
    const nl = head.indexOf("\n");
    return (nl >= 0 ? head.slice(0, nl) : head).trim() || undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 忽略
      }
    }
  }
}

function rememberTitle(conversationId: string, entry: TitleCacheEntry): void {
  if (titleCache.has(conversationId)) {
    titleCache.delete(conversationId);
  } else if (titleCache.size >= MAX_TITLE_CACHE_ENTRIES) {
    const oldest = titleCache.keys().next().value;
    if (oldest !== undefined) titleCache.delete(oldest);
  }
  titleCache.set(conversationId, entry);
}

/**
 * 尝试解析真实对话标题（无显式值且本地 transcript 尚未落盘时返回 undefined，不把 fallback 固化进 meta.json）。
 */
export function tryResolveConversationTitle(
  conversationId: string,
  explicitTitle?: string,
): string | undefined {
  const cleanExplicit = sanitizeConversationTitle(explicitTitle, 40);
  if (cleanExplicit) return cleanExplicit;
  if (conversationId === UNASSIGNED_CONVERSATION_ID) return "手动发起";

  const safeId = normalizeConversationId(conversationId);
  if (!safeId) return undefined;

  const now = Date.now();
  const brainDir = resolveBrainDir();
  const logPath = join(brainDir, safeId, ".system_generated", "logs", "transcript.jsonl");

  const cached = titleCache.get(safeId);
  if (cached) {
    if (cached.title) {
      try {
        const st = statSync(logPath);
        if (st.mtimeMs === cached.mtimeMs) return cached.title;
      } catch {
        return cached.title;
      }
    } else if (now - cached.checkedAt < NEGATIVE_TITLE_TTL_MS) {
      return undefined;
    }
  }

  try {
    if (!existsSync(logPath)) {
      rememberTitle(safeId, { title: undefined, mtimeMs: 0, checkedAt: now });
      return undefined;
    }
    const st = statSync(logPath);
    const firstLine = readTranscriptFirstLine(logPath);
    const title = firstLine ? extractPromptTitleFromFirstLine(firstLine) : undefined;
    rememberTitle(safeId, { title, mtimeMs: st.mtimeMs, checkedAt: now });
    return title;
  } catch {
    rememberTitle(safeId, { title: undefined, mtimeMs: 0, checkedAt: now });
    return undefined;
  }
}

/**
 * 展示层对话标题解析（解析不到真实标题时安全回退为 `对话 <短ID>`）。
 */
export function resolveConversationTitle(
  conversationId: string,
  explicitTitle?: string,
): string {
  if (conversationId === UNASSIGNED_CONVERSATION_ID) return "手动发起";
  return tryResolveConversationTitle(conversationId, explicitTitle) || `对话 ${conversationId.slice(0, 8)}`;
}

export interface BackfillTarget {
  taskId: string;
  sessionId?: string;
  conversationId?: string;
  conversationTitle?: string;
  attributionChecked?: boolean;
}

interface AttributionCandidateMatch {
  conversationId: string;
  conversationTitle?: string;
  /** 2 = dsh_spawn 强特征行（含 watch_cmd），1 = 常规 task_id/session_id 命中（已排除 dsh_status 列表） */
  strength: number;
  /** 命中行的时间戳，越小越接近真实发起对话 */
  hitTs: number;
}

function parseLineTimestamp(line: string, fallbackMs: number): number {
  const m = line.match(CREATED_AT_IN_LINE_RE);
  if (!m) return fallbackMs;
  const parsed = Date.parse(m[1]);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function isBetterMatch(next: AttributionCandidateMatch, cur?: AttributionCandidateMatch): boolean {
  if (!cur) return true;
  if (next.strength !== cur.strength) return next.strength > cur.strength;
  return next.hitTs < cur.hitTs;
}

/**
 * 启动时一次性为尚未检查且缺少 conversationId 的历史任务反查本地最近顶层主对话 transcript.jsonl：
 * 1. 先过滤掉 SYSTEM / SYSTEM_MESSAGE 子代理目录，再计入 MAX_BACKFILL_MAIN_CONVS (25) 主对话配额；
 * 2. 两阶段匹配：先全量扫描精确 task_id（优先 dsh_spawn 强特征含 watch_cmd、排除 dsh_status 列表，同优先级取最早命中时间），
 *    全部主对话扫描完成后，再对仍未命中的任务做 session_id 兜底；
 * 3. 避免较新对话因调用 dsh_status 或引用历史 task_id 而抢占旧对话归属。
 */
export function backfillConversationAttribution(
  targets: BackfillTarget[],
): Array<{ taskId: string; conversationId: string; conversationTitle?: string }> {
  const missing = targets.filter((t) => !t.conversationId && !t.attributionChecked);
  if (missing.length === 0) return [];

  const brainDir = resolveBrainDir();
  if (!existsSync(brainDir)) return [];

  const needByTaskId = new Set<string>();
  const needBySessionId = new Map<string, string[]>();
  for (const t of missing) {
    needByTaskId.add(t.taskId);
    if (t.sessionId) {
      const list = needBySessionId.get(t.sessionId) ?? [];
      list.push(t.taskId);
      needBySessionId.set(t.sessionId, list);
    }
  }

  const dirCandidates: Array<{ convId: string; logPath: string; mtimeMs: number }> = [];
  try {
    for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const convId = normalizeConversationId(entry.name);
      if (!convId) continue;
      const logPath = join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
      if (!existsSync(logPath)) continue;
      try {
        const st = statSync(logPath);
        if (!st.isFile() || st.size === 0 || st.size > MAX_BACKFILL_LOG_BYTES) continue;
        dirCandidates.push({ convId, logPath, mtimeMs: st.mtimeMs });
      } catch {
        // 跳过
      }
    }
  } catch {
    return [];
  }

  dirCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // 第 0 步：先筛选出最多 MAX_BACKFILL_MAIN_CONVS 个真实顶层主对话（跳过 SYSTEM 子代理后再计数）
  const mainConvs: Array<{
    convId: string;
    convTitle?: string;
    mtimeMs: number;
    lines: string[];
  }> = [];

  let probedDirs = 0;
  for (const cand of dirCandidates) {
    if (mainConvs.length >= MAX_BACKFILL_MAIN_CONVS || probedDirs >= MAX_BACKFILL_DIR_PROBES) {
      break;
    }
    probedDirs += 1;
    const firstLine = readTranscriptFirstLine(cand.logPath);
    if (!firstLine) continue;
    if (/"source"\s*:\s*"SYSTEM"/.test(firstLine) || /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(firstLine)) {
      continue;
    }

    let raw: string;
    try {
      raw = readFileSync(cand.logPath, "utf8");
    } catch {
      continue;
    }
    const convTitle = extractPromptTitleFromFirstLine(firstLine);
    // 即使该主对话不含 dsh_spawn 也算一个真实主对话配额，避免无限深扫历史归档
    if (!raw.includes("dsh_spawn") || (!raw.includes("dsh-") && !raw.includes("session-"))) {
      mainConvs.push({ convId: cand.convId, convTitle, mtimeMs: cand.mtimeMs, lines: [] });
      continue;
    }
    mainConvs.push({
      convId: cand.convId,
      convTitle,
      mtimeMs: cand.mtimeMs,
      lines: raw.split("\n"),
    });
  }

  const bestByTaskId = new Map<string, AttributionCandidateMatch>();

  // 阶段 1：跨全部主对话完成精确 task_id 匹配（dsh_spawn 强特征优先，同级按最早命中时间）
  for (const conv of mainConvs) {
    if (conv.lines.length === 0) continue;
    for (const line of conv.lines) {
      if (!line.includes("dsh-")) continue;
      // 排除 dsh_status 列表输出，避免在较新对话查询全局列表时抢占旧对话归属
      if (line.includes("diagnostics") && !line.includes("watch_cmd")) continue;
      const strength = line.includes("watch_cmd") ? 2 : 1;
      const hitTs = parseLineTimestamp(line, conv.mtimeMs);

      TASK_ID_IN_LOG_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = TASK_ID_IN_LOG_RE.exec(line)) !== null) {
        const tid = m[1];
        if (!needByTaskId.has(tid)) continue;
        const candidate: AttributionCandidateMatch = {
          conversationId: conv.convId,
          conversationTitle: conv.convTitle,
          strength,
          hitTs,
        };
        if (isBetterMatch(candidate, bestByTaskId.get(tid))) {
          bestByTaskId.set(tid, candidate);
        }
      }
    }
  }

  // 阶段 2：仅对阶段 1 未命中的剩余任务做 session_id 兜底匹配
  const remainingBySession = new Map<string, string[]>();
  for (const [sid, tids] of needBySessionId.entries()) {
    const left = tids.filter((tid) => !bestByTaskId.has(tid));
    if (left.length > 0) remainingBySession.set(sid, left);
  }

  if (remainingBySession.size > 0) {
    const bestFallback = new Map<string, AttributionCandidateMatch>();
    for (const conv of mainConvs) {
      if (conv.lines.length === 0) continue;
      for (const line of conv.lines) {
        if (!line.includes("session-")) continue;
        if (line.includes("diagnostics") && !line.includes("watch_cmd")) continue;
        const strength = line.includes("watch_cmd") ? 2 : 1;
        const hitTs = parseLineTimestamp(line, conv.mtimeMs);

        SESSION_ID_IN_LOG_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = SESSION_ID_IN_LOG_RE.exec(line)) !== null) {
          const sid = m[1];
          const tids = remainingBySession.get(sid);
          if (!tids) continue;
          const candidate: AttributionCandidateMatch = {
            conversationId: conv.convId,
            conversationTitle: conv.convTitle,
            strength,
            hitTs,
          };
          for (const tid of tids) {
            if (isBetterMatch(candidate, bestFallback.get(tid))) {
              bestFallback.set(tid, candidate);
            }
          }
        }
      }
    }
    for (const [tid, match] of bestFallback.entries()) {
      bestByTaskId.set(tid, match);
    }
  }

  return Array.from(bestByTaskId.entries()).map(([taskId, info]) => ({
    taskId,
    conversationId: info.conversationId,
    conversationTitle: info.conversationTitle,
  }));
}
