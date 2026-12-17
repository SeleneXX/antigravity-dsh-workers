export type WorkerMode = "solo" | "subagent" | "teams";

export type ReasoningEffort = "max" | "xhigh" | "high" | "medium" | "low" | "off";

export type PermissionMode = "read-only" | "workspace-write" | "danger-full-access";

export type TaskStatus = "running" | "completed" | "failed" | "cancelled" | "timed_out";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

export interface TimelineItem {
  id: string;
  ts: number;
  kind: "thinking" | "text" | "tool_call" | "error" | "status";
  turn?: number;
  step?: number;
  text?: string;
  callId?: string;
  tool?: string;
  inputPreview?: string;
  toolStatus?: "running" | "completed" | "error";
  resultPreview?: string;
}

export interface TeamBoardTask {
  id: string;
  subject: string;
  status: string;
  owner?: string;
  ownerId?: string;
  revision?: number;
  blockedBy?: string[];
}

export interface SubagentMember {
  name: string;
  description?: string;
  startedAt: number;
  callId: string;
}

/** 拓扑树中的单个 Agent 节点（Lead / Subagent / Teams 队友 / 孙代理） */
export interface AgentTreeNode {
  sessionId: string;
  parentSessionId?: string;
  name: string;
  label?: string;
  depth: number;
  status: "running" | "completed" | "failed";
  turn: number;
  step: number;
  totalSteps: number;
  toolCallsCount: number;
  lastActivity: string;
  usage: TokenUsage;
  tokPerSec?: number;
  contextWindow?: number;
  contextUsedTokens?: number;
  contextPct?: number;
  recentEvents: Array<{
    kind: "tool" | "text" | "error";
    title: string;
    detail?: string;
    ts?: number;
  }>;
}

/** 复刻 DSH Desktop 底栏的聚合遥测统计 */
export interface TelemetryStats {
  turns: number;
  steps: number;
  totalStepsAllAgents: number;
  tokPerSec?: number;
  totalTokensAllAgents: number;
  cacheHitPct?: number;
  contextWindow?: number;
  contextUsedTokens?: number;
  contextPct?: number;
  activeAgentsCount: number;
  totalAgentsCount: number;
}

export interface ProviderModelOption {
  id: string;
  name?: string;
  supportedEfforts: ReasoningEffort[];
  hasExplicitEfforts: boolean;
}

export interface ProviderOption {
  provider: string;
  models: ProviderModelOption[];
}

export interface ConversationBucket {
  conversationId: string;
  title: string;
  count: number;
  running: number;
  latestTs: number;
}

export interface SpawnTaskInput {
  title?: string;
  task: string;
  cwd: string;
  mode?: WorkerMode;
  effort?: ReasoningEffort;
  permission?: PermissionMode;
  model?: string;
  provider?: string;
  sessionId?: string;
  conversationId?: string;
  conversationTitle?: string;
  addDirs?: string[];
  timeoutSec?: number;
}

export interface TaskSummary {
  taskId: string;
  title: string;
  cwd: string;
  conversationId?: string;
  conversationTitle?: string;
  mode: WorkerMode;
  effort: ReasoningEffort;
  permission: PermissionMode;
  model: string;
  provider: string;
  status: TaskStatus;
  startedAt: number;
  updatedAt?: number;
  endedAt?: number;
  durationMs: number;
  runCount?: number;
  exitCode?: number | null;
  sessionId?: string;
  parentSessionId?: string;
  turn: number;
  step: number;
  totalSteps?: number;
  toolCallsCount: number;
  lastActivity: string;
  usage: TokenUsage;
  teamTasksCount: number;
  teamCompletedCount: number;
  subagentsCount: number;
  changedFiles: string[];
  changedFilesTotal?: number;
  resultPreview?: string;
  error?: string;
  resultFile?: string;
  telemetry?: TelemetryStats;
}

export interface TaskPromptEntry {
  run: number;
  prompt: string;
  startedAt: number;
}

export interface TaskDetail extends TaskSummary {
  teamsCapable?: boolean;
  addDirs?: string[];
  childPid?: number;
  childPatchName?: string;
  ownerServerPid?: number;
  runStartedAt?: number;
  priorDurationMs?: number;
  prompt: string;
  promptHistory?: TaskPromptEntry[];
  result: string;
  stderrTail: string;
  timeline: TimelineItem[];
  teamTasks: TeamBoardTask[];
  subagents: SubagentMember[];
  agentTree: AgentTreeNode[];
  attributionChecked?: boolean;
  snapshotFinalized?: boolean;
  detailTruncated?: boolean;
}
