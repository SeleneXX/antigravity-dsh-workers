import {
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import type {
  AgentTreeNode,
  TaskStatus,
  TeamBoardTask,
  TelemetryStats,
  TokenUsage,
} from "./types.js";

const ZSTD_MAGIC_LE = 0xfd2fb528;
const ZSTD_SKIPPABLE_MIN = 0x184d2a50;
const ZSTD_SKIPPABLE_MAX = 0x184d2a5f;
const MAX_RECURSION_DEPTH = 4;
const MAX_FILE_CACHE_ENTRIES = 300;
const MAX_DIR_CACHE_ENTRIES = 300;
const NEGATIVE_DIR_TTL_RUNNING_MS = 1_500;
const NEGATIVE_DIR_TTL_FINISHED_MS = 30_000;
const MAX_RECENT_EVENTS = 16;

interface ZstdFrameRange {
  start: number;
  end: number;
  skippable?: boolean;
}

interface RawSessionState {
  mtimeMs: number;
  size: number;
  parsedBytes: number;
  headFingerprint: string;
  corruptAtSize?: number;
  sessionCwd?: string;
  usage: TokenUsage;
  turnsCount: number;
  currentTurn: number;
  seenSteps: Set<string>;
  currentStep: number;
  toolCallsCount: number;
  contextWindow?: number;
  lastContextUsed?: number;
  lastActivity: string;
  turnOpen: boolean;
  lastEndReason: string;
  lastTurnStartTime?: number;
  lastEventTime?: number;
  outputTokensTimed: number;
  streamDurationMs: number;
  childrenCatalog: Array<{ childId: string; name: string; label?: string }>;
  seenChildren: Set<string>;
  teamTasks: Map<string, TeamBoardTask>;
  changedFileSet: Set<string>;
  pendingTools: Map<string, { tool: string; input: unknown }>;
  recentEvents: AgentTreeNode["recentEvents"];
  skippedFrames: number;
}

interface DirCacheEntry {
  dir: string | null;
  checkedAt: number;
}

export interface InspectedSessionSnapshot {
  agentTree: AgentTreeNode[];
  teamTasks: TeamBoardTask[];
  changedFiles: string[];
  telemetry: TelemetryStats;
}

const sessionFileCache = new Map<string, RawSessionState>();
const sessionDirLocatorCache = new Map<string, DirCacheEntry>();

/**
 * 与 DSH 官方 @deepseek-ai/dsh-session-persistence-jsonl 的 projectKey 严格一致的工作区目录编码。
 */
export function encodeDshProjectKey(cwd: string): string {
  if (!cwd) return "--root--";
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}

/**
 * 按 RFC 8878 解析多帧串联的 Zstandard 字节流，精确返回每帧 [start, end] 边界与末尾半帧状态，
 * 彻底避免按魔数字串 indexOf 切片导致压缩载荷魔数碰撞丢帧。
 */
export function scanZstdFrames(buffer: Buffer): {
  frames: ZstdFrameRange[];
  nextOffset: number;
  torn: boolean;
  corrupt: boolean;
} {
  const frames: ZstdFrameRange[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) {
      return { frames, nextOffset: start, torn: true, corrupt: false };
    }

    const magic = buffer.readUInt32LE(offset);

    // Skippable Frame: 0x184D2A50..0x184D2A5F + 4 字节小端载荷长度
    if (magic >= ZSTD_SKIPPABLE_MIN && magic <= ZSTD_SKIPPABLE_MAX) {
      if (buffer.length - offset < 8) {
        return { frames, nextOffset: start, torn: true, corrupt: false };
      }
      const skipSize = buffer.readUInt32LE(offset + 4);
      const end = offset + 8 + skipSize;
      if (end > buffer.length) {
        return { frames, nextOffset: start, torn: true, corrupt: false };
      }
      frames.push({ start, end, skippable: true });
      offset = end;
      continue;
    }

    if (magic !== ZSTD_MAGIC_LE) {
      return { frames, nextOffset: start, torn: false, corrupt: true };
    }
    offset += 4;

    if (offset >= buffer.length) {
      return { frames, nextOffset: start, torn: true, corrupt: false };
    }
    const descriptor = buffer.readUInt8(offset);
    offset += 1;

    // 保留位 bit 3..4 必须为 0
    if ((descriptor & 0x18) !== 0) {
      return { frames, nextOffset: start, torn: false, corrupt: true };
    }

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictFlag = descriptor & 0x03;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const fcsBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictBytes + fcsBytes;

    if (buffer.length - offset < remainingHeaderBytes) {
      return { frames, nextOffset: start, torn: true, corrupt: false };
    }
    offset += remainingHeaderBytes;

    // 遍历所有数据块直至 Last_Block === 1
    for (;;) {
      if (buffer.length - offset < 3) {
        return { frames, nextOffset: start, torn: true, corrupt: false };
      }
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) {
        return { frames, nextOffset: start, torn: false, corrupt: true };
      }
      // Block_Type 1 (RLE) 仅占 1 字节载荷，Raw(0) / Compressed(2) 占 blockSize 字节
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) {
        return { frames, nextOffset: start, torn: true, corrupt: false };
      }
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buffer.length - offset < 4) {
        return { frames, nextOffset: start, torn: true, corrupt: false };
      }
      offset += 4;
    }

    frames.push({ start, end: offset });
  }

  return { frames, nextOffset: offset, torn: false, corrupt: false };
}

/**
 * 与 DSH 官方 encodeSegment 对齐的单段目录编码（处理自定义 session_id 中的空格/Unicode/~/./..）。
 */
export function encodeDshSessionSegment(segment: string): string {
  if (!segment) return "~0000";
  if (segment === "." || segment === "..") {
    return segment
      .split("")
      .map((ch) => `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`)
      .join("");
  }
  let out = "";
  for (let i = 0; i < segment.length; i += 1) {
    const code = segment.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch;
    } else {
      out += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
    }
  }
  return out;
}

/**
 * 合并两组 Teams 任务板记录：高 revision 胜出；同 revision 保留非空字段。
 * includeDeleted=true 时保留 deleted 墓碑供内部状态防旧 revision 复活，对外展示传 false 剔除。
 */
export function mergeTeamTaskLists(
  base: TeamBoardTask[],
  incoming: TeamBoardTask[],
  includeDeleted = false,
): TeamBoardTask[] {
  const map = new Map<string, TeamBoardTask>();
  for (const t of base) {
    mergeSingleTeamTask(map, t);
  }
  for (const t of incoming) {
    mergeSingleTeamTask(map, t);
  }
  const all = Array.from(map.values());
  return includeDeleted ? all : all.filter((t) => t.status !== "deleted");
}

function mergeSingleTeamTask(map: Map<string, TeamBoardTask>, incoming: TeamBoardTask): void {
  const existing = map.get(incoming.id);
  if (!existing) {
    map.set(incoming.id, { ...incoming });
    return;
  }
  const incRev = incoming.revision ?? 0;
  const exRev = existing.revision ?? 0;

  if (incRev > exRev) {
    map.set(incoming.id, {
      ...incoming,
      subject: incoming.subject || existing.subject,
      owner: incoming.owner ?? (incoming.ownerId === existing.ownerId ? existing.owner : undefined),
      ownerId: incoming.ownerId ?? existing.ownerId,
      blockedBy: incoming.blockedBy ?? existing.blockedBy,
    });
  } else if (incRev === exRev) {
    map.set(incoming.id, {
      ...existing,
      status: incoming.status || existing.status,
      subject: incoming.subject || existing.subject,
      owner: incoming.owner || existing.owner,
      ownerId: incoming.ownerId || existing.ownerId,
      blockedBy:
        incoming.blockedBy && incoming.blockedBy.length > 0
          ? incoming.blockedBy
          : existing.blockedBy,
    });
  } else {
    // 已有记录 revision 更高，但可回填缺失的 owner/ownerId 展示名
    if (!existing.owner && incoming.owner && (!existing.ownerId || existing.ownerId === incoming.ownerId)) {
      map.set(incoming.id, { ...existing, owner: incoming.owner });
    }
  }
}

/**
 * 读取 DSH 落盘的 session.v4.jsonl.zstd（兼容 v3 回退），增量解码多帧 zstd 并递归还原：
 * - Lead + 所有 Subagent / Teams 队友 / 孙代理拓扑树
 * - Teams 共享任务板（保留完整 ownerName / ownerId / revision）
 * - 受控编辑工具（edit/write/apply_patch）改动文件聚合
 * - 与 DSH Desktop 底栏口径一致的遥测指标（累计 turns/steps、decode tok/s、prompt 上下文占比）
 */
export function inspectDshSession(
  cwd: string,
  rootSessionId: string,
  parentStatus: TaskStatus,
): InspectedSessionSnapshot | null {
  const isRunning = parentStatus === "running";
  const wsDir = findWorkspaceSessionDir(cwd, rootSessionId, isRunning);
  if (!wsDir) return null;

  const visited = new Set<string>();
  const agentTree: AgentTreeNode[] = [];
  const mergedTeamTasks = new Map<string, TeamBoardTask>();
  const mergedChangedFiles = new Set<string>();
  const agentNameById = new Map<string, string>();

  let totalStepsAllAgents = 0;
  let totalTokensAllAgents = 0;
  let sumCacheRead = 0;
  let sumCacheDenom = 0;
  let sumOutTimed = 0;
  let sumStreamMs = 0;
  let rootLastTurnStartTime: number | undefined;

  const walk = (
    sessionId: string,
    parentSessionId: string | undefined,
    name: string,
    label: string | undefined,
    depth: number,
  ) => {
    if (depth > MAX_RECURSION_DEPTH || visited.has(sessionId)) return;
    visited.add(sessionId);

    const logFile = resolveSessionLogFile(wsDir, sessionId);
    if (!logFile) return;

    const raw = parseSessionZstdIncremental(logFile, cwd);
    if (!raw) return;

    if (depth === 0) {
      rootLastTurnStartTime = raw.lastTurnStartTime;
    }

    agentNameById.set(sessionId, name);
    const node = buildAgentNode(raw, {
      sessionId,
      parentSessionId,
      name,
      label,
      depth,
      parentStatus,
      rootLastTurnStartTime,
    });
    agentTree.push(node);

    totalStepsAllAgents += node.totalSteps;
    totalTokensAllAgents += node.usage.totalTokens;
    sumCacheRead += node.usage.cacheReadTokens;
    sumCacheDenom +=
      node.usage.inputTokens + node.usage.cacheReadTokens + node.usage.cacheWriteTokens;
    sumOutTimed += raw.outputTokensTimed;
    sumStreamMs += raw.streamDurationMs;

    for (const task of raw.teamTasks.values()) {
      mergeSingleTeamTask(mergedTeamTasks, task);
    }
    for (const f of raw.changedFileSet) {
      mergedChangedFiles.add(f);
    }

    for (const child of raw.childrenCatalog) {
      walk(child.childId, sessionId, child.name, child.label, depth + 1);
    }
  };

  walk(rootSessionId, undefined, "lead", "主控 Agent", 0);
  if (agentTree.length === 0) return null;

  // 若旧版 team/task 仅有 ownerId 而无 ownerName，利用已解析的 agentNameById 反查补全
  const teamTasks = Array.from(mergedTeamTasks.values())
    .filter((t) => t.status !== "deleted")
    .map((t) => {
      if (!t.owner && t.ownerId) {
        const resolvedName = agentNameById.get(t.ownerId);
        return { ...t, owner: resolvedName ?? t.ownerId.slice(0, 8) };
      }
      return t;
    });

  const rootNode = agentTree[0];
  const tokPerSec =
    sumStreamMs >= 50 ? Math.round((sumOutTimed * 1000) / sumStreamMs) : rootNode.tokPerSec;
  const cacheHitPct =
    sumCacheDenom > 0 ? Math.min(100, Math.round((sumCacheRead / sumCacheDenom) * 100)) : undefined;
  const activeAgentsCount = agentTree.filter((n) => n.status === "running").length;

  const telemetry: TelemetryStats = {
    turns: rootNode.turn,
    steps: rootNode.totalSteps,
    totalStepsAllAgents,
    tokPerSec,
    totalTokensAllAgents,
    cacheHitPct,
    contextWindow: rootNode.contextWindow,
    contextUsedTokens: rootNode.contextUsedTokens,
    contextPct: rootNode.contextPct,
    activeAgentsCount,
    totalAgentsCount: agentTree.length,
  };

  return {
    agentTree,
    teamTasks,
    changedFiles: Array.from(mergedChangedFiles),
    telemetry,
  };
}

function buildAgentNode(
  raw: RawSessionState,
  meta: {
    sessionId: string;
    parentSessionId?: string;
    name: string;
    label?: string;
    depth: number;
    parentStatus: TaskStatus;
    rootLastTurnStartTime?: number;
  },
): AgentTreeNode {
  const totalSteps = Math.max(raw.seenSteps.size, raw.currentStep);
  const turns = Math.max(raw.turnsCount, raw.currentTurn);

  let status: AgentTreeNode["status"];
  let lastActivity = raw.lastActivity;

  if (
    raw.lastEndReason === "error" ||
    raw.lastEndReason === "aborted" ||
    raw.lastEndReason === "interrupted"
  ) {
    status = "failed";
  } else if (raw.turnOpen) {
    if (meta.parentStatus === "running") {
      // 若子节点最后事件时间与文件修改时间早于主控最新一轮 turn/start，说明它属于上一轮被强杀的残留子代理，并非当前轮运行中
      const childLatestTs = Math.max(raw.lastEventTime ?? 0, raw.mtimeMs || 0);
      if (
        meta.depth > 0 &&
        meta.rootLastTurnStartTime &&
        childLatestTs > 0 &&
        childLatestTs < meta.rootLastTurnStartTime - 2_000
      ) {
        status = "failed";
        lastActivity = "前轮中断";
      } else {
        status = "running";
      }
    } else if (
      meta.parentStatus === "cancelled" ||
      meta.parentStatus === "timed_out" ||
      meta.parentStatus === "failed"
    ) {
      status = "failed";
      lastActivity =
        meta.parentStatus === "timed_out"
          ? "已超时中止"
          : meta.parentStatus === "cancelled"
            ? "已手动终止"
            : "异常中断";
    } else if (meta.depth > 0) {
      // 父级已正常结束但子会话仍停留在 open turn，按异常未收尾处理而非误报 completed
      status = "failed";
      lastActivity = "未正常结束";
    } else {
      status = "completed";
    }
  } else if (
    meta.depth === 0 &&
    (meta.parentStatus === "failed" ||
      meta.parentStatus === "cancelled" ||
      meta.parentStatus === "timed_out")
  ) {
    // 根节点与父任务最终异常/取消状态保持一致，避免卡片显示失败但 Lead 节点仍显示已完成
    status = "failed";
  } else if (turns > 0 || totalSteps > 0) {
    status = "completed";
  } else {
    status =
      meta.parentStatus === "running"
        ? "running"
        : meta.parentStatus === "completed"
          ? "completed"
          : "failed";
  }

  const tokPerSec =
    raw.streamDurationMs >= 50
      ? Math.round((raw.outputTokensTimed * 1000) / raw.streamDurationMs)
      : undefined;

  let contextPct: number | undefined;
  if (raw.contextWindow && raw.contextWindow > 0 && raw.lastContextUsed !== undefined) {
    const rawPct = Math.min(100, Math.max(0, (raw.lastContextUsed / raw.contextWindow) * 100));
    contextPct = rawPct > 0 && rawPct < 10 ? Math.round(rawPct * 10) / 10 : Math.round(rawPct);
  }

  return {
    sessionId: meta.sessionId,
    parentSessionId: meta.parentSessionId,
    name: meta.name,
    label: meta.label,
    depth: meta.depth,
    status,
    turn: turns,
    step: raw.currentStep,
    totalSteps,
    toolCallsCount: raw.toolCallsCount,
    lastActivity,
    usage: { ...raw.usage },
    tokPerSec,
    contextWindow: raw.contextWindow,
    contextUsedTokens: raw.lastContextUsed,
    contextPct,
    recentEvents: raw.recentEvents.map((e) => ({ ...e })),
  };
}

function resolveSessionLogFile(wsDir: string, sessionId: string): string | null {
  const encodedSeg = encodeDshSessionSegment(sessionId);
  const segs = encodedSeg === sessionId ? [encodedSeg] : [encodedSeg, sessionId];
  for (const seg of segs) {
    const v4 = join(wsDir, seg, "session.v4.jsonl.zstd");
    if (tryStat(v4)) return v4;
    const v3 = join(wsDir, seg, "session.v3.jsonl.zstd");
    if (tryStat(v3)) return v3;
  }
  return null;
}

function tryStat(filePath: string): Stats | null {
  try {
    return statSync(filePath);
  } catch {
    return null;
  }
}

function findWorkspaceSessionDir(
  cwd: string,
  sessionId: string,
  isRunning: boolean,
): string | null {
  const now = Date.now();
  const cached = sessionDirLocatorCache.get(sessionId);
  if (cached) {
    // LRU 提升
    sessionDirLocatorCache.delete(sessionId);
    sessionDirLocatorCache.set(sessionId, cached);
    if (cached.dir) {
      if (resolveSessionLogFile(cached.dir, sessionId)) {
        return cached.dir;
      }
      // 曾缓存目录但文件已被删，失效后重查
      sessionDirLocatorCache.delete(sessionId);
    } else {
      const ttl = isRunning ? NEGATIVE_DIR_TTL_RUNNING_MS : NEGATIVE_DIR_TTL_FINISHED_MS;
      if (now - cached.checkedAt < ttl) {
        return null;
      }
    }
  }

  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  const sessionsRoot = join(dshHome, "sessions");
  if (!tryStat(sessionsRoot)?.isDirectory()) {
    rememberDir(sessionId, null, now);
    return null;
  }

  // 1) 按 DSH 官方 projectKey 编码直接定位
  const encoded = encodeDshProjectKey(cwd);
  const directDir = join(sessionsRoot, encoded);
  if (resolveSessionLogFile(directDir, sessionId)) {
    rememberDir(sessionId, directDir, now);
    return directDir;
  }

  // 2) 兜底扫一层工作区目录（处理大小写/符号链接差异）
  try {
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = join(sessionsRoot, entry.name);
      if (resolveSessionLogFile(candidate, sessionId)) {
        rememberDir(sessionId, candidate, now);
        return candidate;
      }
    }
  } catch {
    // 忽略目录扫描异常
  }

  rememberDir(sessionId, null, now);
  return null;
}

function rememberDir(sessionId: string, dir: string | null, checkedAt: number): void {
  sessionDirLocatorCache.delete(sessionId);
  while (sessionDirLocatorCache.size >= MAX_DIR_CACHE_ENTRIES) {
    const firstKey = sessionDirLocatorCache.keys().next().value;
    if (!firstKey) break;
    sessionDirLocatorCache.delete(firstKey);
  }
  sessionDirLocatorCache.set(sessionId, { dir, checkedAt });
}

function createEmptyRawState(): RawSessionState {
  return {
    mtimeMs: 0,
    size: 0,
    parsedBytes: 0,
    headFingerprint: "",
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
    },
    turnsCount: 0,
    currentTurn: 0,
    seenSteps: new Set(),
    currentStep: 0,
    toolCallsCount: 0,
    lastActivity: "初始化中…",
    turnOpen: false,
    lastEndReason: "",
    outputTokensTimed: 0,
    streamDurationMs: 0,
    childrenCatalog: [],
    seenChildren: new Set(),
    teamTasks: new Map(),
    changedFileSet: new Set(),
    pendingTools: new Map(),
    recentEvents: [],
    skippedFrames: 0,
  };
}

/**
 * 基于字节偏移量增量解析 Zstd JSONL 会话文件（LRU 缓存，仅缓存与展示无关的原始状态）。
 * 增量前校验文件头 32 字节指纹，防非追加重写误拼接；对永久性尾部损坏记录 corruptAtSize 避免反复全解。
 */
function parseSessionZstdIncremental(
  filePath: string,
  fallbackCwd: string,
): RawSessionState | null {
  const st = tryStat(filePath);
  if (!st || !st.isFile() || st.size === 0) return null;

  const cached = sessionFileCache.get(filePath);
  if (cached) {
    // LRU 命中提升
    sessionFileCache.delete(filePath);
    sessionFileCache.set(filePath, cached);

    if (cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached;
    }

    // 已知尾部存在永久性损坏且文件尺寸与头部 32B 指纹均未变化时直接复用，避免每轮重复冷解析
    if (cached.corruptAtSize !== undefined && st.size === cached.corruptAtSize && cached.headFingerprint) {
      const headCheck = readSliceSafe(filePath, 0, Math.min(32, st.size));
      if (headCheck && headCheck.toString("hex") === cached.headFingerprint) {
        cached.mtimeMs = st.mtimeMs;
        return cached;
      }
    }

    // 文件仅在尾部追加：校验文件头 32 字节指纹一致后，仅读取 [cached.parsedBytes, st.size) 新增区间
    if (st.size >= cached.parsedBytes && cached.headFingerprint) {
      const headNow = readSliceSafe(filePath, 0, Math.min(32, st.size));
      if (headNow && headNow.toString("hex") === cached.headFingerprint) {
        const deltaLen = st.size - cached.parsedBytes;
        if (deltaLen === 0) {
          cached.mtimeMs = st.mtimeMs;
          cached.size = st.size;
          return cached;
        }

        const deltaBuf = readSliceSafe(filePath, cached.parsedBytes, deltaLen);
        if (deltaBuf) {
          const scan = scanZstdFrames(deltaBuf);
          if (!scan.corrupt) {
            decodeAndFoldFrames(deltaBuf, scan.frames, cached, fallbackCwd);
            cached.parsedBytes += scan.nextOffset;
            cached.mtimeMs = st.mtimeMs;
            cached.size = st.size;
            cached.corruptAtSize = undefined;
            return cached;
          }
        }
      }
      // 头部指纹变化（非追加重写）或增量边界异常，回退全量冷解析
    }
  }

  let fullBuf: Buffer;
  try {
    fullBuf = readFileSync(filePath);
  } catch {
    return null;
  }

  const scan = scanZstdFrames(fullBuf);
  if (scan.frames.length === 0) return null;

  const fresh = createEmptyRawState();
  decodeAndFoldFrames(fullBuf, scan.frames, fresh, fallbackCwd);
  fresh.parsedBytes = scan.nextOffset;
  fresh.headFingerprint = fullBuf.subarray(0, Math.min(32, fullBuf.length)).toString("hex");
  fresh.corruptAtSize = scan.corrupt ? st.size : undefined;
  fresh.mtimeMs = st.mtimeMs;
  fresh.size = st.size;

  sessionFileCache.delete(filePath);
  while (sessionFileCache.size >= MAX_FILE_CACHE_ENTRIES) {
    const oldestKey = sessionFileCache.keys().next().value;
    if (!oldestKey) break;
    sessionFileCache.delete(oldestKey);
  }
  sessionFileCache.set(filePath, fresh);
  return fresh;
}

function readSliceSafe(filePath: string, offset: number, length: number): Buffer | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const n = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

function decodeAndFoldFrames(
  buf: Buffer,
  frames: ZstdFrameRange[],
  state: RawSessionState,
  fallbackCwd: string,
): void {
  for (const frame of frames) {
    if (frame.skippable) continue;
    let text: string;
    try {
      text = zstdDecompressSync(buf.subarray(frame.start, frame.end)).toString("utf8");
    } catch {
      state.skippedFrames += 1;
      continue;
    }

    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      foldSessionEvent(state, evt, fallbackCwd);
    }
  }
}

function foldSessionEvent(
  state: RawSessionState,
  evt: Record<string, unknown>,
  fallbackCwd: string,
): void {
  const type = String(evt.type ?? "");
  const data = asRecord(evt.data) ?? {};
  const ts = typeof evt.time === "number" ? evt.time : undefined;
  if (ts !== undefined && (state.lastEventTime === undefined || ts > state.lastEventTime)) {
    state.lastEventTime = ts;
  }

  const pushRecent = (ev: AgentTreeNode["recentEvents"][number]) => {
    state.recentEvents.push(ev);
    if (state.recentEvents.length > MAX_RECENT_EVENTS) {
      state.recentEvents.shift();
    }
  };

  if (type === "session") {
    const evtCwd = pickNonEmptyString(evt.cwd, data.cwd);
    if (evtCwd) state.sessionCwd = evtCwd;
    return;
  }

  if (type === "request/context") {
    if (typeof data.contextWindow === "number" && data.contextWindow > 0) {
      state.contextWindow = data.contextWindow;
    }
    return;
  }

  if (type === "turn/start") {
    state.turnOpen = true;
    state.lastEndReason = "";
    state.turnsCount += 1;
    if (ts !== undefined) state.lastTurnStartTime = ts;
    if (typeof data.turn === "number" && data.turn > 0) {
      state.currentTurn = data.turn;
    }
    return;
  }

  if (type === "turn/end") {
    state.turnOpen = false;
    const reason = asRecord(data.reason);
    const kind = String(reason?.kind ?? "completed");
    state.lastEndReason = kind;
    if (kind === "completed") {
      state.lastActivity = "已完成";
    } else if (kind === "interrupted") {
      state.lastActivity = "已中断";
      pushRecent({ kind: "error", title: "会话中断", detail: "进程在本轮完成前退出", ts });
    } else if (kind === "error" || kind === "aborted") {
      const detail = extractErrorSummary(reason) || kind;
      state.lastActivity = `异常 (${kind})`;
      pushRecent({ kind: "error", title: `执行${kind === "aborted" ? "中止" : "出错"}`, detail, ts });
    }
    return;
  }

  if (type === "step/start") {
    if (typeof data.turn === "number" && data.turn > 0) state.currentTurn = data.turn;
    if (typeof data.step === "number" && data.step > 0) {
      state.currentStep = data.step;
      const turnKey = state.currentTurn || state.turnsCount || 1;
      state.seenSteps.add(`${turnKey}:${data.step}`);
    }
    state.lastActivity = `第 ${state.currentStep} 步推理中…`;
    return;
  }

  if (type === "step/end") {
    if (typeof data.turn === "number" && data.turn > 0) state.currentTurn = data.turn;
    if (typeof data.step === "number" && data.step > 0) {
      const turnKey = state.currentTurn || state.turnsCount || 1;
      state.seenSteps.add(`${turnKey}:${data.step}`);
    }
    return;
  }

  if (type === "assistant/message") {
    const u = asRecord(data.usage) ?? extractUsageFromStream(data.stream);
    if (u) {
      const inp = Number(u.inputTokens ?? 0);
      const out = Number(u.outputTokens ?? 0);
      const reas = Number(u.reasoningTokens ?? 0);
      const cr = Number(u.cacheReadTokens ?? 0);
      const cw = Number(u.cacheWriteTokens ?? 0);
      const tot =
        u.totalTokens !== undefined && u.totalTokens !== null
          ? Number(u.totalTokens)
          : inp + out + cr + cw;

      state.usage.inputTokens += inp;
      state.usage.outputTokens += out;
      state.usage.reasoningTokens += reas;
      state.usage.cacheReadTokens += cr;
      state.usage.cacheWriteTokens += cw;
      state.usage.totalTokens += tot;

      // 对齐 DSH dsh-token-meter 口径：prompt 上下文压力 = input + cacheRead + cacheWrite（不含 output）
      const stepCtx = inp + cr + cw;
      if (stepCtx > 0) state.lastContextUsed = stepCtx;

      // 对齐 DSH dsh-experimental-client-ui-stats 口径：decode = evt.time - firstTokenTime
      const decodeMs = extractDecodeDurationMs(data.stream, ts);
      if (decodeMs > 0 && out > 0) {
        state.outputTokensTimed += out;
        state.streamDurationMs += decodeMs;
      }
    }

    const textPreview = extractAssistantTextPreview(data.message);
    if (textPreview) {
      state.lastActivity = textPreview;
      pushRecent({ kind: "text", title: "输出", detail: textPreview, ts });
    }
    return;
  }

  if (type === "tool/call") {
    state.toolCallsCount += 1;
    const callId = pickNonEmptyString(data.callId, data.id) ?? "";
    const toolName = pickNonEmptyString(data.tool, data.name) ?? "tool";
    const rawArgs = data.input !== undefined ? data.input : data.arguments;
    const parsedArgs = parseToolArguments(rawArgs);

    state.lastActivity = `调用 ${toolName}`;
    if (callId) {
      state.pendingTools.set(callId, { tool: toolName, input: parsedArgs });
    }
    pushRecent({
      kind: "tool",
      title: toolName,
      detail: previewCompact(parsedArgs, 140),
      ts,
    });
    return;
  }

  if (type === "tool/result") {
    const msg = asRecord(data.message);
    const msgSource = asRecord(msg?.source);
    const callId =
      pickNonEmptyString(msg?.toolCallId, msgSource?.callId, data.callId, data.id) ?? "";
    const isErr =
      msg?.isError === true ||
      data.error !== undefined ||
      (typeof data.status === "string" && data.status !== "completed");

    const pending = callId ? state.pendingTools.get(callId) : undefined;
    if (callId) state.pendingTools.delete(callId);

    if (pending && !isErr) {
      const effectiveCwd = state.sessionCwd || fallbackCwd;
      collectChangedFiles(state.changedFileSet, effectiveCwd, pending.tool, pending.input);
    } else if (isErr) {
      const errSummary = extractErrorSummary(data.error);
      const errContent = extractMessageContentPreview(msg?.content, 120);
      const errRec = asRecord(data.error);
      const errHasMessage = Boolean(pickNonEmptyString(errRec?.message));
      const errDetail =
        errSummary && !errHasMessage && errContent
          ? compact(`${errSummary}: ${errContent}`, 140)
          : errSummary || errContent || previewCompact(data.result, 120) || "工具执行失败";
      pushRecent({
        kind: "error",
        title: `${pending?.tool ?? pickNonEmptyString(msg?.toolName) ?? "tool"} 失败`,
        detail: errDetail,
        ts,
      });
    }
    return;
  }

  if (type === "subagent/catalog") {
    const childId = pickNonEmptyString(data.childId);
    if (childId && !state.seenChildren.has(childId)) {
      state.seenChildren.add(childId);
      const rawLabel = pickNonEmptyString(data.label);
      const label = rawLabel ? compact(rawLabel, 160) : undefined;
      const name = pickNonEmptyString(data.name) ?? (label ? compact(label, 24) : childId.slice(0, 8));
      state.childrenCatalog.push({ childId, name, label });
    }
    return;
  }

  if (type === "team/task") {
    const t = asRecord(data.task);
    const tid = pickNonEmptyString(t?.id);
    if (t && tid) {
      const status = pickNonEmptyString(t.status) ?? "pending";
      const owner = pickNonEmptyString(t.ownerName, t.owner);
      const ownerId = pickNonEmptyString(t.ownerId);
      mergeSingleTeamTask(state.teamTasks, {
        id: tid,
        subject: pickNonEmptyString(t.subject) ?? tid,
        status,
        owner,
        ownerId,
        revision: typeof t.revision === "number" ? t.revision : undefined,
        blockedBy: Array.isArray(t.blockedBy) ? t.blockedBy.map(String) : undefined,
      });
    }
  }
}

/**
 * 复刻 DSH 官方 assistantStreamFirstTokenTime：跳过 block-start/空片段，定位首个有效 token delta 时间。
 */
function assistantStreamFirstTokenTime(stream: unknown): number | undefined {
  if (!Array.isArray(stream)) return undefined;
  for (const item of stream) {
    const rec = asRecord(item);
    if (!rec) continue;
    const recType = String(rec.type ?? "");

    if (recType === "chunk") {
      const chunk = asRecord(rec.chunk);
      if (!chunk || typeof rec.time !== "number") continue;
      const cType = String(chunk.type ?? "");
      if (
        (cType === "text-delta" || cType === "reasoning-delta") &&
        typeof chunk.text === "string" &&
        chunk.text !== ""
      ) {
        return rec.time;
      }
      if (
        cType === "tool-call-delta" &&
        ((typeof chunk.argumentsDelta === "string" && chunk.argumentsDelta !== "") ||
          chunk.name !== undefined)
      ) {
        return rec.time;
      }
      continue;
    }

    // 压缩 run 块：text-chunks / reasoning-chunks / tool-call-chunks
    if (
      (recType === "text-chunks" ||
        recType === "reasoning-chunks" ||
        recType === "tool-call-chunks") &&
      typeof rec.time0 === "number"
    ) {
      if (recType === "tool-call-chunks" && rec.name !== undefined) {
        return rec.time0;
      }
      const fragments = recType === "tool-call-chunks" ? rec.args : rec.texts;
      if (!Array.isArray(fragments)) continue;
      const dt = Array.isArray(rec.dt) ? rec.dt : [];
      let t = rec.time0;
      for (let i = 0; i < fragments.length; i += 1) {
        if (i > 0 && typeof dt[i - 1] === "number") {
          t += dt[i - 1] as number;
        }
        if (typeof fragments[i] === "string" && fragments[i] !== "") {
          return t;
        }
      }
    }
  }
  return undefined;
}

function extractStreamMaxTime(stream: unknown): number | undefined {
  if (!Array.isArray(stream)) return undefined;
  let maxT = 0;
  for (const item of stream) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (typeof rec.time === "number" && rec.time > maxT) maxT = rec.time;
    if (typeof rec.time0 === "number") {
      let t = rec.time0;
      if (Array.isArray(rec.dt)) {
        for (const d of rec.dt) {
          if (typeof d === "number") t += d;
        }
      }
      if (t > maxT) maxT = t;
    }
  }
  return maxT > 0 ? maxT : undefined;
}

function extractDecodeDurationMs(stream: unknown, evtTime?: number): number {
  const firstToken = assistantStreamFirstTokenTime(stream);
  if (firstToken === undefined) return 0;
  const endTime = evtTime ?? extractStreamMaxTime(stream);
  if (endTime === undefined || endTime <= firstToken) return 0;
  const delta = endTime - firstToken;
  return delta > 0 && delta <= 600_000 ? delta : 0;
}

function extractUsageFromStream(stream: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(stream)) return undefined;
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const rec = asRecord(stream[i]);
    if (!rec || rec.type !== "chunk") continue;
    const chunk = asRecord(rec.chunk);
    if (chunk?.type === "usage") {
      const nested = asRecord(chunk.usage);
      return nested ?? chunk;
    }
  }
  return undefined;
}

function parseToolArguments(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

function extractErrorSummary(err: unknown): string | undefined {
  if (!err) return undefined;
  if (typeof err === "string" && err.trim()) return compact(err, 120);
  const rec = asRecord(err);
  if (!rec) return undefined;
  const code = pickNonEmptyString(rec.code);
  const name = pickNonEmptyString(rec.name);
  const message = pickNonEmptyString(rec.message);
  if (message) {
    const prefix = code ? `[${code}] ` : name ? `${name}: ` : "";
    return compact(`${prefix}${message}`, 120);
  }
  if (code || name) {
    return compact([name, code].filter(Boolean).join(" / "), 120);
  }
  return undefined;
}

function extractMessageContentPreview(
  content: unknown,
  maxLen: number,
  allowedTypes?: Set<string>,
): string | undefined {
  if (typeof content === "string" && content.trim()) {
    return compact(content, maxLen);
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const b = asRecord(block);
      if (!b) continue;
      if (allowedTypes && !allowedTypes.has(String(b.type ?? ""))) continue;
      if (typeof b.text === "string" && b.text.trim()) {
        parts.push(b.text.trim());
      }
    }
    if (parts.length > 0) return compact(parts.join(" "), maxLen);
  }
  return undefined;
}

const ASSISTANT_TEXT_ONLY = new Set(["text"]);

function extractAssistantTextPreview(message: unknown): string | undefined {
  const rec = asRecord(message);
  if (!rec) return undefined;
  // 严格只取 type === "text" 的对外输出块，绝不把 reasoning 思考内容误当成对外输出
  return extractMessageContentPreview(rec.content, 80, ASSISTANT_TEXT_ONLY);
}

function collectChangedFiles(
  target: Set<string>,
  cwd: string,
  tool: string,
  inputObj: unknown,
): void {
  const obj = asRecord(inputObj);
  if (!obj) return;
  const name = tool.toLowerCase();
  const paths: string[] = [];

  if (name === "edit" || name === "write" || name === "write_file" || name === "edit_file") {
    for (const key of ["file_path", "path", "target_file", "filePath"]) {
      if (typeof obj[key] === "string" && obj[key]) paths.push(String(obj[key]));
    }
  } else if (name === "apply_patch") {
    const patchText = String(obj.patch ?? obj.input ?? obj.diff ?? "");
    const regex = /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move\s+to):\s+(.+)$/gm;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(patchText)) !== null) paths.push(m[1].trim());
  }

  for (const p of paths) {
    target.add(isAbsolute(p) ? resolve(p) : resolve(cwd, p));
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return undefined;
}

function previewCompact(val: unknown, maxLen: number): string {
  if (val === undefined || val === null) return "";
  const raw = typeof val === "string" ? val : JSON.stringify(val);
  return compact(raw, maxLen);
}

function compact(text: string, maxLen: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= maxLen ? one : `${one.slice(0, maxLen)}…`;
}
