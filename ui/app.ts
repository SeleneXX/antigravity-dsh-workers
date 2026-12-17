import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type {
  AgentTreeNode,
  ConversationBucket,
  PermissionMode,
  ProviderModelOption,
  ProviderOption,
  ReasoningEffort,
  TaskDetail,
  TaskSummary,
  TelemetryStats,
  WorkerMode,
} from "../src/types.js";

type DetailTab = "result" | "timeline" | "teams" | "logs";

interface CwdBucket {
  cwd: string;
  count: number;
  running: number;
}

interface Diagnostics {
  dataDir: string;
  dshSource: string;
  defaultBaseUrl: string;
  providers?: ProviderOption[];
  mountedMcps?: string[];
  configWarning?: string;
  activeCount: number;
  totalCount: number;
}

interface SpawnDraft {
  mode: WorkerMode;
  effort: ReasoningEffort;
  permission: PermissionMode;
  provider: string;
  model: string;
}

interface DshQuoteItem {
  id: string;
  text: string;
  preview: string;
  tabName: string;
}

interface ActiveSelectionQuote {
  taskId: string;
  text: string;
  tabName: string;
}

interface UiState {
  connected: boolean;
  connectError: string | null;
  pollWarning: string | null;
  consecutivePollErrors: number;
  canMessage: boolean;
  canUpdateContext: boolean;
  diagnostics: Diagnostics | null;
  tasks: TaskSummary[];
  conversationBuckets: ConversationBucket[];
  convFilter: string | null;
  boundConversationId: string | null;
  boundConversationTitle: string | null;
  cwdBuckets: CwdBucket[];
  cwdFilter: string | null;
  selectedTaskId: string | null;
  detail: TaskDetail | null;
  detailLoading: boolean;
  detailError: string | null;
  activeTab: DetailTab;
  selectedAgentId: string | null;
  showSpawnDrawer: boolean;
  showAllModels: boolean;
  pollingBusy: boolean;
  refreshQueued: boolean;
  spawnSubmitting: boolean;
  followupSubmitting: boolean;
  draft: SpawnDraft;
  expandedDetails: Set<string>;
  dshQuotes: DshQuoteItem[];
  dshQuoteTaskId: string | null;
}

const VALID_DOT_STATUSES = new Set(["running", "completed", "failed", "cancelled", "timed_out"]);
const UNASSIGNED_CONVERSATION_ID = "__unassigned__";
const MAX_QUOTE_CHARS = 12_000;
const MAX_DSH_QUOTES = 5;

const state: UiState = {
  connected: false,
  connectError: null,
  pollWarning: null,
  consecutivePollErrors: 0,
  canMessage: false,
  canUpdateContext: false,
  diagnostics: null,
  tasks: [],
  conversationBuckets: [],
  convFilter: null,
  boundConversationId: null,
  boundConversationTitle: null,
  cwdBuckets: [],
  cwdFilter: null,
  selectedTaskId: null,
  detail: null,
  detailLoading: false,
  detailError: null,
  activeTab: "result",
  selectedAgentId: null,
  showSpawnDrawer: false,
  showAllModels: false,
  pollingBusy: false,
  refreshQueued: false,
  spawnSubmitting: false,
  followupSubmitting: false,
  draft: {
    mode: "solo",
    effort: "high",
    permission: "danger-full-access",
    provider: "deepseek-official",
    model: "deepseek-flash",
  },
  expandedDetails: new Set(),
  dshQuotes: [],
  dshQuoteTaskId: null,
};

let toastTimer: number | undefined;
let pollTimer: number | undefined;
let selectionDebounceTimer: number | undefined;
let topoToggleTimer: number | undefined;
let lastRenderedHeaderSig = "";
let lastRenderedTabsSig = "";
let lastRenderedActiveTab: DetailTab | null = null;
let lastRenderedBodySig = "";
let lastRenderedBodyTaskId: string | null = null;
let lastRenderedBodyTab: DetailTab | null = null;
let lastFollowupCanShow: boolean | null = null;
let lastRenderedTelSig = "";
let lastRenderedListSig = "";
let lastRenderedConvBarSig = "";
let lastRenderedCwdBarSig = "";
let lastRenderedModelSig = "";
let detailRequestSeq = 0;
let listMutationEpoch = 0;
let hasLoadedServerList = false;
let quoteSeq = 0;
let activeSelectionQuote: ActiveSelectionQuote | null = null;
let isPointerHeldInDetail = false;
let isPointerSelectingDetail = false;
let isSelectionSyncPending = false;
let pendingDeferredBodyRefresh = false;
let quoteMainSubmitting = false;
let lastQuoteActionAt = 0;
const followupDrafts = new Map<string, string>();

const app = new App({ name: "dsh-workers-monitor", version: "0.5.0" }, {});
const togglePaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

// 静态外壳 DOM 引用（挂载一次，后续分区局部更新，绝不整树重建）
interface ShellRefs {
  engineDot: HTMLElement;
  statsEl: HTMLElement;
  clearBtn: HTMLButtonElement;
  connBanner: HTMLElement;
  spawnDrawer: HTMLFormElement;
  spawnTitle: HTMLInputElement;
  spawnCwd: HTMLInputElement;
  spawnTask: HTMLTextAreaElement;
  spawnHint: HTMLElement;
  segMode: HTMLElement;
  segEffort: HTMLElement;
  segPermission: HTMLElement;
  segModelRow: HTMLElement;
  segModel: HTMLElement;
  sidebarCount: HTMLElement;
  convFilterBar: HTMLElement;
  cwdFilterBar: HTMLElement;
  taskListEl: HTMLElement;
  detailHeaderEl: HTMLElement;
  detailTabsEl: HTMLElement;
  detailBodyEl: HTMLElement;
  telemetryBarEl: HTMLElement;
  followupForm: HTMLFormElement;
  followupQuotesEl: HTMLElement;
  followupInput: HTMLInputElement;
  quotePopoverEl: HTMLElement;
  toastEl: HTMLElement;
}

let refs!: ShellRefs;

// ── 统一状态切换辅助 ────────────────────────────────────────────────────────
function normalizeCwdUi(cwd: string): string {
  const unified = cwd.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  if (/^[a-zA-Z]:/.test(unified)) return unified.toLowerCase();
  return unified;
}

function selectTask(taskId: string | null, opts?: { keepDetailIfSame?: boolean }) {
  const prevTaskId = state.selectedTaskId;
  const changed = prevTaskId !== taskId;
  state.selectedTaskId = taskId;
  if (changed) {
    // 按任务隔离追问草稿，防止切换任务后误把任务 A 草稿发给任务 B
    if (prevTaskId && refs?.followupInput) {
      const prevDraft = refs.followupInput.value;
      if (prevDraft) followupDrafts.set(prevTaskId, prevDraft);
      else followupDrafts.delete(prevTaskId);
    }
    if (refs?.followupInput) {
      refs.followupInput.value = taskId ? (followupDrafts.get(taskId) ?? "") : "";
    }
    if (topoToggleTimer) {
      window.clearTimeout(topoToggleTimer);
      topoToggleTimer = undefined;
    }
    isPointerHeldInDetail = false;
    isPointerSelectingDetail = false;
    isSelectionSyncPending = false;
    pendingDeferredBodyRefresh = false;
    state.selectedAgentId = null;
    state.detailError = null;
    state.detail = null;
    state.detailLoading = Boolean(taskId);
    state.dshQuotes = [];
    state.dshQuoteTaskId = taskId;
    renderFollowupQuotes();
    clearDetailSelection();
    hideQuotePopover();
  } else if (!taskId) {
    if (refs?.followupInput) refs.followupInput.value = "";
    if (topoToggleTimer) {
      window.clearTimeout(topoToggleTimer);
      topoToggleTimer = undefined;
    }
    isPointerHeldInDetail = false;
    isPointerSelectingDetail = false;
    isSelectionSyncPending = false;
    pendingDeferredBodyRefresh = false;
    state.selectedAgentId = null;
    state.detailError = null;
    state.detail = null;
    state.detailLoading = false;
    state.dshQuotes = [];
    state.dshQuoteTaskId = null;
    renderFollowupQuotes();
    clearDetailSelection();
    hideQuotePopover();
  } else if (!opts?.keepDetailIfSame) {
    state.detailError = null;
  }
}

function matchesConvUi(t: TaskSummary, convFilter: string | null): boolean {
  if (!convFilter) return true;
  if (convFilter === UNASSIGNED_CONVERSATION_ID) return !t.conversationId;
  return t.conversationId === convFilter;
}

function compareTasksUi(a: TaskSummary, b: TaskSummary): number {
  const aRun = a.status === "running" ? 1 : 0;
  const bRun = b.status === "running" ? 1 : 0;
  if (aRun !== bRun) return bRun - aRun;
  const aTs = a.updatedAt ?? a.startedAt;
  const bTs = b.updatedAt ?? b.startedAt;
  if (bTs !== aTs) return bTs - aTs;
  return b.startedAt - a.startedAt;
}

function getEffectiveConversationBuckets(): ConversationBucket[] {
  const base: ConversationBucket[] =
    state.conversationBuckets.length > 0
      ? state.conversationBuckets.map((b) => ({ ...b }))
      : (() => {
          const map = new Map<string, ConversationBucket>();
          for (const t of state.tasks) {
            const cid = t.conversationId || UNASSIGNED_CONVERSATION_ID;
            const ts = t.updatedAt ?? t.startedAt;
            const existing = map.get(cid);
            if (existing) {
              existing.count += 1;
              if (t.status === "running") existing.running += 1;
              if (ts >= existing.latestTs) {
                existing.latestTs = ts;
                if (t.conversationTitle) existing.title = t.conversationTitle;
              }
            } else {
              map.set(cid, {
                conversationId: cid,
                title:
                  t.conversationTitle ||
                  (cid === UNASSIGNED_CONVERSATION_ID ? "手动发起" : `对话 ${cid.slice(0, 8)}`),
                count: 1,
                running: t.status === "running" ? 1 : 0,
                latestTs: ts,
              });
            }
          }
          return Array.from(map.values()).sort((a, b) => {
            const aAct = a.running > 0 ? 1 : 0;
            const bAct = b.running > 0 ? 1 : 0;
            if (aAct !== bAct) return bAct - aAct;
            return b.latestTs - a.latestTs;
          });
        })();

  if (
    state.boundConversationId &&
    !base.some((b) => b.conversationId === state.boundConversationId)
  ) {
    base.unshift({
      conversationId: state.boundConversationId,
      title: state.boundConversationTitle || `对话 ${state.boundConversationId.slice(0, 8)}`,
      count: 0,
      running: 0,
      latestTs: 0,
    });
  }
  return base;
}

function getEffectiveCwdBuckets(): CwdBucket[] {
  if (state.cwdBuckets.length > 0) return state.cwdBuckets;
  const map = new Map<string, CwdBucket & { latestTs: number }>();
  for (const t of state.tasks) {
    if (!matchesConvUi(t, state.convFilter)) continue;
    const key = normalizeCwdUi(t.cwd);
    const ts = t.updatedAt ?? t.startedAt;
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
      if (t.status === "running") existing.running += 1;
      if (ts > existing.latestTs) {
        existing.latestTs = ts;
        existing.cwd = t.cwd;
      }
    } else {
      map.set(key, {
        cwd: t.cwd,
        count: 1,
        running: t.status === "running" ? 1 : 0,
        latestTs: ts,
      });
    }
  }
  return Array.from(map.values())
    .sort((a, b) => {
      const aAct = a.running > 0 ? 1 : 0;
      const bAct = b.running > 0 ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return b.latestTs - a.latestTs;
    })
    .map(({ cwd, count, running }) => ({ cwd, count, running }));
}

function getVisibleTasks(): TaskSummary[] {
  const normCwd = state.cwdFilter ? normalizeCwdUi(state.cwdFilter) : null;
  return state.tasks
    .filter((t) => {
      if (!matchesConvUi(t, state.convFilter)) return false;
      if (normCwd && normalizeCwdUi(t.cwd) !== normCwd) return false;
      return true;
    })
    .sort(compareTasksUi);
}

/**
 * 仅在刚拿到服务端无筛选且未截断的全量快照后，才安全回收已删除任务的折叠态与追问草稿，
 * 避免切换筛选芯片时拿局部旧列表误删其他对话/目录的草稿与展开状态。
 */
function pruneStaleTaskUiCaches(fullTasks: TaskSummary[], totalCount?: number) {
  if (state.expandedDetails.size === 0 && followupDrafts.size === 0) return;
  if (typeof totalCount === "number" && fullTasks.length < totalCount) return;
  const validIds = new Set(fullTasks.map((t) => t.taskId));
  for (const key of Array.from(state.expandedDetails)) {
    const colonIdx = key.indexOf(":");
    const tid = colonIdx > 0 ? key.slice(0, colonIdx) : key;
    if (!validIds.has(tid)) state.expandedDetails.delete(key);
  }
  for (const tid of Array.from(followupDrafts.keys())) {
    if (!validIds.has(tid)) followupDrafts.delete(tid);
  }
}

/**
 * 在渲染 topbar / list 之前统一校验并对齐 convFilter、cwdFilter 与 selectedTaskId，
 * 杜绝筛选失效后顶栏与列表打架、或左右栏展示不同范围任务的状态撕裂。
 * 返回 true 表示当前筛选被重置且需要向服务端重新拉取列表。
 */
function reconcileSelectionAndFilter(): boolean {
  let filterReset = false;

  // 若用户选中了非当前绑定的其他对话且服务端权威桶中已不存在（含全部清空归零场景），自动回退到全部；当前绑定对话始终保留
  if (state.convFilter && state.convFilter !== state.boundConversationId && hasLoadedServerList) {
    if (!state.conversationBuckets.some((b) => b.conversationId === state.convFilter)) {
      state.convFilter = null;
      filterReset = true;
    }
  }

  const cwdBuckets = getEffectiveCwdBuckets();
  if (state.cwdFilter) {
    const normFilter = normalizeCwdUi(state.cwdFilter);
    const existsInBuckets = cwdBuckets.some((b) => normalizeCwdUi(b.cwd) === normFilter);
    if (!existsInBuckets) {
      state.cwdFilter = null;
      filterReset = true;
    }
  }

  const visible = getVisibleTasks();
  if (!state.selectedTaskId || !visible.some((t) => t.taskId === state.selectedTaskId)) {
    selectTask(visible[0]?.taskId ?? null);
  }
  return filterReset;
}

// ── 宿主事件回调（必须在 connect() 之前注册） ───────────────────────────────
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

app.ontoolinput = (params) => {
  const args = params.arguments;
  // 筛选与绑定状态由服务端校验后通过 ontoolresult 权威下发，避免非法入参污染前端轮询陷入报错死循环
  if (args && typeof args.selected_task_id === "string" && args.selected_task_id.trim()) {
    selectTask(args.selected_task_id.trim());
  }
};

app.ontoolcancelled = () => {
  showToast("面板刷新请求已取消");
};

app.ontoolresult = (result) => {
  if ((result as { isError?: boolean }).isError) return;
  const sc = (result as { structuredContent?: Record<string, unknown> }).structuredContent;
  if (!sc) return;

  if (Array.isArray(sc.conversationBuckets)) {
    state.conversationBuckets = sc.conversationBuckets as ConversationBucket[];
    hasLoadedServerList = true;
  }

  const prevBound = state.boundConversationId;
  const incomingBound =
    typeof sc.boundConversationId === "string" && sc.boundConversationId
      ? sc.boundConversationId
      : null;
  const incomingCwd =
    typeof sc.cwdFilter === "string" && sc.cwdFilter.trim() ? sc.cwdFilter.trim() : null;

  if (incomingBound) {
    state.boundConversationId = incomingBound;
    if (typeof sc.boundConversationTitle === "string" && sc.boundConversationTitle) {
      state.boundConversationTitle = sc.boundConversationTitle;
    }
    // 仅在首次绑定或切换绑定对话时自动切入该对话，尊重用户在同一绑定对话内手动切到「全部」的操作
    if (prevBound !== incomingBound) {
      state.convFilter = incomingBound;
      if (!incomingCwd) state.cwdFilter = null;
    }
  }
  if (incomingCwd) {
    state.cwdFilter = incomingCwd;
  }

  const sameConv = (state.convFilter ?? null) === (incomingBound ?? null);
  const sameCwd =
    (state.cwdFilter ? normalizeCwdUi(state.cwdFilter) : null) ===
    (incomingCwd ? normalizeCwdUi(incomingCwd) : null);
  const needReloadForFilterMismatch = !sameConv || !sameCwd;

  if (sc.diagnostics && typeof sc.diagnostics === "object") {
    state.diagnostics = sc.diagnostics as Diagnostics;
    syncModelSegments();
  }
  if (!needReloadForFilterMismatch) {
    if (Array.isArray(sc.tasks)) {
      state.tasks = sc.tasks as TaskSummary[];
      if (!state.convFilter && !state.cwdFilter) {
        pruneStaleTaskUiCaches(state.tasks, state.diagnostics?.totalCount);
      }
    }
    if (Array.isArray(sc.cwdBuckets)) {
      state.cwdBuckets = sc.cwdBuckets as CwdBucket[];
    }
  }
  if (typeof sc.selectedTaskId === "string" && sc.selectedTaskId) {
    selectTask(sc.selectedTaskId, { keepDetailIfSame: true });
  }
  const filterReset = reconcileSelectionAndFilter();
  updateTopbar();
  updateTaskList();
  if (filterReset || needReloadForFilterMismatch) {
    void refreshAll(false);
  } else if (state.selectedTaskId) {
    void refreshDetail(state.selectedTaskId);
  } else {
    updateDetailArea(true);
  }
};

// ── 外壳一次性挂载 ──────────────────────────────────────────────────────────
function mountShell() {
  const root = document.getElementById("root")!;
  root.innerHTML = `
    <div class="shell">
      <div class="topbar">
        <div class="brand">
          <span class="brand-title">
            <span class="engine-dot" id="engine-dot" title="DSH 引擎状态"></span>
            DSH Workers
          </span>
          <div class="stats" id="stats-region"></div>
        </div>
        <div class="actions">
          <button class="primary" type="button" data-action="toggle-spawn">+ 新建任务</button>
          <button type="button" data-action="refresh">刷新</button>
          <button type="button" id="btn-clear" data-action="clear-finished" disabled>清空已完成</button>
        </div>
      </div>

      <div class="conn-banner hidden" id="conn-banner"></div>

      <form class="spawn-drawer hidden" id="spawn-form">
        <div class="form-grid">
          <label class="field">
            <span class="field-label">任务名称（可选）</span>
            <input class="text-input" id="spawn-title" name="title" placeholder="例如：分析认证模块依赖" />
          </label>
          <label class="field">
            <span class="field-label">工作目录</span>
            <input class="text-input" id="spawn-cwd" name="cwd" placeholder="项目目录绝对路径，例如 /path/to/project" required />
          </label>
        </div>

        <div class="field-row">
          <div class="field">
            <span class="field-label">执行模式</span>
            <div class="segmented" id="seg-mode"></div>
          </div>
          <div class="field">
            <span class="field-label">思考强度</span>
            <div class="segmented" id="seg-effort"></div>
          </div>
          <div class="field">
            <span class="field-label">目录权限</span>
            <div class="segmented" id="seg-permission"></div>
          </div>
        </div>

        <div class="field hidden" id="seg-model-row">
          <span class="field-label">模型</span>
          <div class="model-bar" id="seg-model"></div>
        </div>

        <label class="field">
          <span class="field-label">任务说明</span>
          <textarea class="text-area" id="spawn-task" name="task" placeholder="写明目标范围、约束边界与期望输出（后台子代理看不到当前对话）" required></textarea>
        </label>

        <div class="spawn-footer">
          <span class="spawn-hint" id="spawn-hint">后台独立运行，不会阻塞主对话</span>
          <div class="actions">
            <button type="button" data-action="toggle-spawn">取消</button>
            <button type="submit" class="primary">启动任务</button>
          </div>
        </div>
      </form>

      <div class="workspace">
        <div class="sidebar">
          <div class="sidebar-head">
            <span>任务列表</span>
            <span id="sidebar-count">0</span>
          </div>
          <div class="conv-filter-bar hidden" id="conv-filter-bar"></div>
          <div class="cwd-filter-bar hidden" id="cwd-filter-bar"></div>
          <div class="task-list" id="task-list-region"></div>
        </div>
        <div class="detail-pane">
          <div class="detail-header hidden" id="detail-header-region"></div>
          <div class="tabs hidden" id="detail-tabs-region"></div>
          <div class="detail-body" id="detail-body-region"></div>
          <div class="telemetry-bar hidden" id="telemetry-bar-region"></div>
          <form class="followup-bar hidden" id="followup-form">
            <div class="followup-quotes hidden" id="followup-quotes"></div>
            <div class="followup-input-row">
              <input class="text-input" id="followup-input" aria-label="沿用当前会话继续追问" placeholder="沿用当前会话继续追问或要求修正…" />
              <button type="submit" class="primary">继续执行</button>
            </div>
          </form>
        </div>
      </div>

      <div class="quote-popover hidden" id="quote-popover" role="toolbar" aria-label="划词引用"></div>
      <div class="toast hidden" id="toast-region" role="status" aria-live="polite"></div>
    </div>
  `;

  refs = {
    engineDot: document.getElementById("engine-dot")!,
    statsEl: document.getElementById("stats-region")!,
    clearBtn: document.getElementById("btn-clear") as HTMLButtonElement,
    connBanner: document.getElementById("conn-banner")!,
    spawnDrawer: document.getElementById("spawn-form") as HTMLFormElement,
    spawnTitle: document.getElementById("spawn-title") as HTMLInputElement,
    spawnCwd: document.getElementById("spawn-cwd") as HTMLInputElement,
    spawnTask: document.getElementById("spawn-task") as HTMLTextAreaElement,
    spawnHint: document.getElementById("spawn-hint")!,
    segMode: document.getElementById("seg-mode")!,
    segEffort: document.getElementById("seg-effort")!,
    segPermission: document.getElementById("seg-permission")!,
    segModelRow: document.getElementById("seg-model-row")!,
    segModel: document.getElementById("seg-model")!,
    sidebarCount: document.getElementById("sidebar-count")!,
    convFilterBar: document.getElementById("conv-filter-bar")!,
    cwdFilterBar: document.getElementById("cwd-filter-bar")!,
    taskListEl: document.getElementById("task-list-region")!,
    detailHeaderEl: document.getElementById("detail-header-region")!,
    detailTabsEl: document.getElementById("detail-tabs-region")!,
    detailBodyEl: document.getElementById("detail-body-region")!,
    telemetryBarEl: document.getElementById("telemetry-bar-region")!,
    followupForm: document.getElementById("followup-form") as HTMLFormElement,
    followupQuotesEl: document.getElementById("followup-quotes")!,
    followupInput: document.getElementById("followup-input") as HTMLInputElement,
    quotePopoverEl: document.getElementById("quote-popover")!,
    toastEl: document.getElementById("toast-region")!,
  };

  renderSpawnSegments();
  bindEvents(root);
}

// ── 分段切换控件（彻底替代原生 <select>） ────────────────────────────────────
function renderSpawnSegments() {
  const modeOptions: Array<{ value: WorkerMode; label: string }> = [
    { value: "solo", label: "单兵" },
    { value: "subagent", label: "子代理" },
    { value: "teams", label: "Teams 协作" },
  ];
  refs.segMode.innerHTML = modeOptions
    .map(
      (opt) =>
        `<button type="button" class="seg-btn${state.draft.mode === opt.value ? " active" : ""}" data-seg="mode" data-val="${opt.value}">${opt.label}</button>`,
    )
    .join("");

  const activeModel = getSelectedModelOption();
  const allowedEfforts = activeModel.supportedEfforts;
  if (!allowedEfforts.includes(state.draft.effort)) {
    state.draft.effort = allowedEfforts.includes("high") ? "high" : (allowedEfforts[0] ?? "off");
  }
  const effortLabels: Record<ReasoningEffort, string> = {
    max: "最高",
    xhigh: "极高",
    high: "高",
    medium: "中",
    low: "低",
    off: "关闭",
  };
  refs.segEffort.innerHTML = allowedEfforts
    .map(
      (val) =>
        `<button type="button" class="seg-btn${state.draft.effort === val ? " active" : ""}" data-seg="effort" data-val="${val}">${effortLabels[val]}</button>`,
    )
    .join("");

  const permOptions: Array<{ value: PermissionMode; label: string; warn?: boolean }> = [
    { value: "read-only", label: "只读" },
    { value: "workspace-write", label: "可写工作区" },
    { value: "danger-full-access", label: "完全权限", warn: true },
  ];
  refs.segPermission.innerHTML = permOptions
    .map((opt) => {
      const active = state.draft.permission === opt.value;
      const cls = `seg-btn${active ? (opt.warn ? " active warn-active" : " active") : ""}`;
      return `<button type="button" class="${cls}" data-seg="permission" data-val="${opt.value}">${opt.label}</button>`;
    })
    .join("");

  if (state.draft.permission === "danger-full-access") {
    refs.spawnHint.textContent = "⚠ 完全权限 + 免审批：可读写工作区外文件与执行命令（纯调研建议改选「只读」）";
    refs.spawnHint.classList.add("warn-hint");
  } else {
    refs.spawnHint.textContent = "后台独立运行（无硬超时），不会阻塞主对话";
    refs.spawnHint.classList.remove("warn-hint");
  }

  syncModelSegments();
}

function syncModelSegments(force = false) {
  const providers = state.diagnostics?.providers ?? [];
  const totalModels = providers.reduce((acc, p) => acc + p.models.length, 0);
  const sig = JSON.stringify([
    providers,
    state.draft.provider,
    state.draft.model,
    state.showAllModels,
    totalModels,
  ]);
  if (!force && sig === lastRenderedModelSig) return;
  lastRenderedModelSig = sig;

  if (totalModels <= 1) {
    refs.segModelRow.classList.add("hidden");
    return;
  }

  refs.segModelRow.classList.remove("hidden");
  const curModel = getSelectedModelOption();
  const curLabel =
    state.draft.provider === "deepseek-official"
      ? curModel.name || curModel.id
      : `${curModel.name || curModel.id} · ${state.draft.provider}`;

  const isDefault =
    state.draft.provider === "deepseek-official" && state.draft.model === "deepseek-flash";

  const quickBar = `
    <span class="pill pill-running">${escapeHtml(curLabel)}</span>
    ${
      !isDefault
        ? `<button type="button" class="ghost" data-seg="model" data-provider="deepseek-official" data-val="deepseek-flash">恢复默认 DeepSeek Flash</button>`
        : ""
    }
    <button type="button" class="ghost" data-action="toggle-models">${state.showAllModels ? "收起模型列表 ▴" : `切换其他模型 (${totalModels}) ▾`}</button>
  `;

  if (!state.showAllModels) {
    refs.segModel.innerHTML = quickBar;
    return;
  }

  const groupsHtml = providers
    .map((p) => {
      const groupTitle = p.provider === "deepseek-official" ? "DeepSeek" : p.provider;
      const chips = p.models
        .map((m) => {
          const active = state.draft.provider === p.provider && state.draft.model === m.id;
          return `<button type="button" class="seg-btn${active ? " active" : ""}" data-seg="model" data-provider="${escapeHtml(p.provider)}" data-val="${escapeHtml(m.id)}">${escapeHtml(m.name || m.id)}</button>`;
        })
        .join("");
      return `
        <div class="model-group">
          <span class="model-group-label">${escapeHtml(groupTitle)}</span>
          <div class="model-chips">${chips}</div>
        </div>
      `;
    })
    .join("");

  refs.segModel.innerHTML = `${quickBar}<div class="model-groups" style="width:100%">${groupsHtml}</div>`;
}

function getSelectedModelOption(): ProviderModelOption {
  const list = state.diagnostics?.providers ?? [];
  const prov = list.find((p) => p.provider === state.draft.provider);
  const found = prov?.models.find((m) => m.id === state.draft.model);
  if (found) return found;
  return {
    id: state.draft.model || "deepseek-flash",
    name: state.draft.model || "DeepSeek Flash",
    supportedEfforts:
      state.draft.provider === "deepseek-official" ? ["max", "high", "low", "off"] : ["off"],
    hasExplicitEfforts: state.draft.provider === "deepseek-official",
  };
}

// ── 分区局部更新 ────────────────────────────────────────────────────────────
function shortDirName(cwd: string, includeParent = false): string {
  const parts = cwd.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) return cwd;
  if (includeParent && parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return parts[parts.length - 1] || cwd;
}

function updateTopbar() {
  const visible = getVisibleTasks();
  const runningCount = visible.filter((t) => t.status === "running").length;
  const completedCount = visible.filter((t) => t.status === "completed").length;
  const failedCount = visible.filter(
    (t) => t.status === "failed" || t.status === "timed_out",
  ).length;
  const finishedCount = visible.length - runningCount;

  const isOffline = !state.connected || Boolean(state.connectError) || Boolean(state.pollWarning);
  refs.engineDot.classList.toggle("offline", isOffline);
  refs.engineDot.title = state.pollWarning
    ? state.pollWarning
    : state.diagnostics
      ? `已就绪 · 网关: ${state.diagnostics.defaultBaseUrl}`
      : state.connectError ?? "正在连接…";

  refs.statsEl.innerHTML = [
    `<span class="pill ${runningCount > 0 ? "pill-running" : ""}">运行中 ${runningCount}</span>`,
    `<span class="pill pill-completed">已完成 ${completedCount}</span>`,
    failedCount > 0 ? `<span class="pill pill-failed">异常 ${failedCount}</span>` : "",
  ].join("");

  refs.clearBtn.disabled = finishedCount === 0;
  refs.clearBtn.title =
    state.convFilter || state.cwdFilter
      ? "仅清空当前筛选范围（对话/目录）下的已结束任务"
      : "清空所有已结束任务";
  refs.sidebarCount.textContent = String(visible.length);

  const bannerMsg = state.connectError
    ? `连接异常：${state.connectError}`
    : state.pollWarning
      ? state.pollWarning
      : state.diagnostics?.configWarning
        ? `配置告警：${state.diagnostics.configWarning}`
        : null;
  if (bannerMsg) {
    refs.connBanner.textContent = bannerMsg;
    refs.connBanner.classList.remove("hidden");
  } else {
    refs.connBanner.classList.add("hidden");
  }
}

function updateConvFilterBar(buckets: ConversationBucket[], force = false) {
  const totalCount = buckets.reduce((acc, b) => acc + b.count, 0) || state.tasks.length;
  const barSig = JSON.stringify([
    state.convFilter ?? "",
    state.boundConversationId ?? "",
    totalCount,
    buckets.map((b) => [b.conversationId, b.title, b.count, b.running]),
  ]);
  if (!force && barSig === lastRenderedConvBarSig) return;
  lastRenderedConvBarSig = barSig;

  const shouldShow =
    Boolean(state.boundConversationId) || buckets.length > 0 || Boolean(state.convFilter);
  if (!shouldShow) {
    refs.convFilterBar.classList.add("hidden");
    return;
  }

  const prevScrollLeft = refs.convFilterBar.scrollLeft;
  const boundBucket = state.boundConversationId
    ? buckets.find((b) => b.conversationId === state.boundConversationId)
    : undefined;
  const otherBuckets = state.boundConversationId
    ? buckets.filter((b) => b.conversationId !== state.boundConversationId)
    : buckets;

  const renderConvChip = (b: ConversationBucket, isBound: boolean): string => {
    const active = state.convFilter === b.conversationId;
    const rawLabel = isBound ? "本对话" : b.title;
    const clipped = sliceUnicode(rawLabel, 12);
    const label = clipped.truncated ? `${clipped.text}…` : clipped.text;
    const dot = safeNum(b.running) > 0 ? `<span class="chip-run-dot" aria-hidden="true"></span>` : "";
    const tip =
      b.conversationId === UNASSIGNED_CONVERSATION_ID
        ? `手动发起（未绑定 AGY 对话） · ${safeNum(b.count)} 个任务`
        : `${b.title} (${b.conversationId})${safeNum(b.running) > 0 ? ` · 运行中 ${safeNum(b.running)}` : ""}`;
    return `<button type="button" class="cwd-chip conv-chip${active ? " active" : ""}" data-conv-filter="${escapeHtml(b.conversationId)}" title="${escapeHtml(tip)}">${dot}${escapeHtml(label)} (${safeNum(b.count)})</button>`;
  };

  const allRunning = buckets.some((b) => safeNum(b.running) > 0);
  const allChip = `<button type="button" class="cwd-chip conv-chip${!state.convFilter ? " active" : ""}" data-conv-filter="" title="显示全部 AGY 对话的 DSH Worker">${allRunning ? `<span class="chip-run-dot" aria-hidden="true"></span>` : ""}全部 (${safeNum(totalCount)})</button>`;

  const chips: string[] = [`<span class="filter-bar-label">对话</span>`];
  if (boundBucket) {
    chips.push(renderConvChip(boundBucket, true));
    chips.push(allChip);
  } else {
    chips.push(allChip);
  }
  for (const b of otherBuckets) {
    chips.push(renderConvChip(b, false));
  }

  refs.convFilterBar.classList.remove("hidden");
  refs.convFilterBar.innerHTML = chips.join("");
  refs.convFilterBar.scrollLeft = prevScrollLeft;
}

function updateCwdFilterBar(buckets: CwdBucket[], force = false) {
  const totalCount = buckets.reduce((acc, b) => acc + b.count, 0) || state.tasks.length;
  const barSig = JSON.stringify([
    state.cwdFilter ? normalizeCwdUi(state.cwdFilter) : "",
    totalCount,
    buckets.map((b) => [normalizeCwdUi(b.cwd), b.count, b.running]),
  ]);
  if (!force && barSig === lastRenderedCwdBarSig) return;
  lastRenderedCwdBarSig = barSig;

  if (buckets.length <= 1) {
    refs.cwdFilterBar.classList.add("hidden");
    return;
  }

  const prevScrollLeft = refs.cwdFilterBar.scrollLeft;

  // 检测同名末级目录，冲突时自动展示「上级/当前」两级区分
  const baseNameFreq = new Map<string, number>();
  for (const b of buckets) {
    const base = shortDirName(b.cwd, false).toLowerCase();
    baseNameFreq.set(base, (baseNameFreq.get(base) ?? 0) + 1);
  }

  const normFilter = state.cwdFilter ? normalizeCwdUi(state.cwdFilter) : null;
  refs.cwdFilterBar.classList.remove("hidden");
  refs.cwdFilterBar.innerHTML = [
    `<span class="filter-bar-label">目录</span>`,
    `<button type="button" class="cwd-chip${!normFilter ? " active" : ""}" data-cwd-filter="">全部 (${safeNum(totalCount)})</button>`,
    ...buckets.map((b) => {
      const active = normFilter !== null && normalizeCwdUi(b.cwd) === normFilter;
      const base = shortDirName(b.cwd, false);
      const label = (baseNameFreq.get(base.toLowerCase()) ?? 0) > 1 ? shortDirName(b.cwd, true) : base;
      const dot = safeNum(b.running) > 0 ? `<span class="chip-run-dot" aria-hidden="true"></span>` : "";
      return `<button type="button" class="cwd-chip${active ? " active" : ""}" data-cwd-filter="${escapeHtml(b.cwd)}" title="${escapeHtml(b.cwd)}">${dot}${escapeHtml(label)} (${safeNum(b.count)})</button>`;
    }),
  ].join("");
  refs.cwdFilterBar.scrollLeft = prevScrollLeft;
}

function updateTaskList(force = false) {
  const convBuckets = getEffectiveConversationBuckets();
  updateConvFilterBar(convBuckets, force);

  const cwdBuckets = getEffectiveCwdBuckets();
  updateCwdFilterBar(cwdBuckets, force);

  const visibleTasks = getVisibleTasks();
  const sig = JSON.stringify({
    selected: state.selectedTaskId,
    convFilter: state.convFilter ?? null,
    cwdFilter: state.cwdFilter ? normalizeCwdUi(state.cwdFilter) : null,
    tasks: visibleTasks.map((t) => [
      t.taskId,
      t.title,
      t.cwd,
      t.conversationId ?? "",
      t.mode,
      t.effort,
      t.status,
      t.runCount ?? 1,
      Math.floor(safeNum(t.durationMs) / 1000),
      safeNum(t.toolCallsCount),
      safeNum(t.telemetry?.totalTokensAllAgents ?? t.usage.totalTokens),
      safeNum(t.teamCompletedCount),
      safeNum(t.teamTasksCount),
      safeNum(t.subagentsCount),
      t.lastActivity,
    ]),
  });
  if (!force && sig === lastRenderedListSig) return;
  lastRenderedListSig = sig;

  const prevScroll = refs.taskListEl.scrollTop;

  if (visibleTasks.length === 0) {
    if (state.convFilter || state.cwdFilter) {
      refs.taskListEl.innerHTML = `
        <div class="sidebar-empty">
          <div>当前筛选下暂无 DSH Worker</div>
          <button type="button" class="ghost" data-action="reset-filters">查看全部对话</button>
        </div>
      `;
    } else {
      refs.taskListEl.innerHTML = `
        <div class="sidebar-empty">
          <div>暂无运行记录</div>
          <div>发起任务后会实时显示在此处</div>
        </div>
      `;
    }
    return;
  }

  refs.taskListEl.innerHTML = visibleTasks
    .map((t) => {
      const selected = t.taskId === state.selectedTaskId ? " selected" : "";
      const modeClass = t.mode === "teams" ? "tag tag-teams" : "tag";
      const runBadge =
        (t.runCount ?? 1) > 1 ? `<span class="tag">${safeNum(t.runCount)} 轮会话</span>` : "";
      const teamBadge =
        t.teamTasksCount > 0
          ? `<span class="tag tag-teams">看板 ${safeNum(t.teamCompletedCount)}/${safeNum(t.teamTasksCount)}</span>`
          : t.subagentsCount > 0
            ? `<span class="tag">${safeNum(t.subagentsCount) + 1} 节点</span>`
            : "";
      const tokCount = safeNum(t.telemetry?.totalTokensAllAgents ?? t.usage.totalTokens);
      const actionBtn =
        t.status === "running"
          ? `<button type="button" class="danger card-action-btn" data-action="kill" data-id="${escapeHtml(t.taskId)}" title="终止任务">终止</button>`
          : `<button type="button" class="ghost card-action-btn" data-action="delete" data-id="${escapeHtml(t.taskId)}" title="删除记录">×</button>`;

      return `
        <div class="task-card${selected}" data-select-id="${escapeHtml(t.taskId)}">
          <div class="card-head">
            <div class="card-title-row">
              <span class="dot ${safeDotClass(t.status)}"></span>
              <span class="card-title" title="${escapeHtml(t.title)}">${escapeHtml(t.title)}</span>
            </div>
            ${actionBtn}
          </div>
          <div class="card-meta">
            <span class="${modeClass}">${escapeHtml(modeLabel(t.mode))}</span>
            <span class="tag">${escapeHtml(effortLabel(t.effort))}</span>
            ${runBadge}
            ${teamBadge}
            <span class="meta-stat">${formatDuration(t.durationMs)}</span>
            <span class="meta-stat">${safeNum(t.toolCallsCount)} 次工具</span>
            <span class="meta-stat">${formatTokens(tokCount)} tok</span>
          </div>
          <div class="card-activity" title="${escapeHtml(t.lastActivity)}">${escapeHtml(t.lastActivity)}</div>
        </div>
      `;
    })
    .join("");

  refs.taskListEl.scrollTop = prevScroll;
}

function updateDetailArea(force = false) {
  // 场景 1：完全无任务，展示居中就绪看板
  if (!state.selectedTaskId) {
    const online = state.connected && !state.connectError;
    const emptySig = JSON.stringify([
      "empty",
      online,
      state.connectError ?? "",
      state.tasks.length,
      state.diagnostics?.defaultBaseUrl ?? "",
      state.diagnostics?.dshSource ?? "",
      state.diagnostics?.mountedMcps ?? [],
      state.diagnostics?.configWarning ?? "",
    ]);
    if (!force && emptySig === lastRenderedBodySig) return;
    lastRenderedHeaderSig = "";
    lastRenderedTabsSig = "";
    lastRenderedBodySig = emptySig;
    lastRenderedBodyTaskId = null;
    lastRenderedBodyTab = null;
    lastFollowupCanShow = null;
    lastRenderedTelSig = "";
    pendingDeferredBodyRefresh = false;

    refs.detailHeaderEl.classList.add("hidden");
    refs.detailTabsEl.classList.add("hidden");
    refs.telemetryBarEl.classList.add("hidden");
    refs.followupForm.classList.add("hidden");
    clearDetailSelection();
    hideQuotePopover();

    const d = state.diagnostics;
    const badgeClass = online ? "pill pill-completed" : "pill pill-failed";
    const badgeText = online ? "在线" : state.connectError ? "离线" : "连接中";
    const heading = online
      ? "DSH Workers 已就绪"
      : state.connectError
        ? "DSH Workers 连接失败"
        : "正在连接 DSH Workers…";

    refs.detailBodyEl.innerHTML = `
      <div class="welcome-wrap">
        <div class="welcome-card">
          <div class="welcome-header">
            <div>
              <h3 class="welcome-title">${escapeHtml(heading)}</h3>
              <p class="welcome-desc">由 DeepSeek Harness 驱动的并行后台子代理与实时监控面板</p>
            </div>
            <span class="${badgeClass}">${escapeHtml(badgeText)}</span>
          </div>

          <div class="welcome-steps">
            <div class="welcome-step">
              <span class="step-num">1</span>
              <span>主对话中调用 <code>dsh_spawn</code> 即可同时发起多个后台调研或编码任务</span>
            </div>
            <div class="welcome-step">
              <span class="step-num">2</span>
              <span>在此实时查看思考过程、工具调用、Agents 拓扑树与 Teams 协作看板</span>
            </div>
            <div class="welcome-step">
              <span class="step-num">3</span>
              <span>任务完成后可原地沿用会话继续执行，或一键将结论回传主对话</span>
            </div>
          </div>

          <div class="actions">
            <button type="button" class="primary" data-action="toggle-spawn"${online ? "" : " disabled"}>+ 新建任务</button>
          </div>

          ${
            d
              ? `
            <div class="diag-box">
              <span class="diag-key">默认模型</span>
              <span class="diag-val">deepseek-flash · 思考强度：高 (high)</span>
              <span class="diag-key">接口网关</span>
              <span class="diag-val" title="${escapeHtml(d.defaultBaseUrl)}">${escapeHtml(d.defaultBaseUrl)}</span>
              <span class="diag-key">按需 MCP</span>
              <span class="diag-val" title="${escapeHtml((d.mountedMcps ?? []).join(", ") || "未配置 DSH_ALLOWED_MCPS")}">${escapeHtml((d.mountedMcps ?? []).join(" / ") || "未配置")}</span>
              <span class="diag-key">运行引擎</span>
              <span class="diag-val" title="${escapeHtml(d.dshSource)}">${escapeHtml(d.dshSource)}</span>
              ${
                d.configWarning
                  ? `<span class="diag-key" style="color:var(--warn-fg)">配置告警</span><span class="diag-val" style="color:var(--warn-fg)" title="${escapeHtml(d.configWarning)}">${escapeHtml(d.configWarning)}</span>`
                  : ""
              }
            </div>`
              : ""
          }
        </div>
      </div>
    `;
    return;
  }

  // 场景 2：加载详情失败
  if (state.detailError && (!state.detail || state.detail.taskId !== state.selectedTaskId)) {
    const errSig = `detail-err:${state.selectedTaskId}:${state.detailError}`;
    if (!force && errSig === lastRenderedBodySig) return;
    lastRenderedHeaderSig = "";
    lastRenderedTabsSig = "";
    lastRenderedBodySig = errSig;
    lastRenderedBodyTaskId = null;
    lastRenderedBodyTab = null;
    lastFollowupCanShow = null;
    lastRenderedTelSig = "";
    pendingDeferredBodyRefresh = false;

    refs.detailHeaderEl.classList.add("hidden");
    refs.detailTabsEl.classList.add("hidden");
    refs.telemetryBarEl.classList.add("hidden");
    refs.followupForm.classList.add("hidden");
    clearDetailSelection();
    hideQuotePopover();
    refs.detailBodyEl.innerHTML = `<div class="welcome-wrap"><div style="color:var(--err-fg)">加载任务详情失败：${escapeHtml(state.detailError)}</div></div>`;
    return;
  }

  // 场景 3：切换任务加载中
  if (state.detailLoading || !state.detail || state.detail.taskId !== state.selectedTaskId) {
    const loadingSig = `loading:${state.selectedTaskId}`;
    if (!force && loadingSig === lastRenderedBodySig) return;
    lastRenderedHeaderSig = "";
    lastRenderedTabsSig = "";
    lastRenderedBodySig = loadingSig;
    lastRenderedBodyTaskId = null;
    lastRenderedBodyTab = null;
    lastFollowupCanShow = null;
    lastRenderedTelSig = "";
    pendingDeferredBodyRefresh = false;

    refs.detailHeaderEl.classList.add("hidden");
    refs.detailTabsEl.classList.add("hidden");
    refs.telemetryBarEl.classList.add("hidden");
    refs.followupForm.classList.add("hidden");
    clearDetailSelection();
    hideQuotePopover();
    refs.detailBodyEl.innerHTML = `<div class="welcome-wrap"><div style="color:var(--fg-2)">正在加载任务详情…</div></div>`;
    return;
  }

  const detail = state.detail;
  const leadSteps = safeNum(detail.telemetry?.steps ?? detail.totalSteps ?? detail.step);

  // 1) 头部独立刷新（含秒级耗时，绝不牵连 detailBodyEl 重建）
  const headerSig = JSON.stringify([
    detail.taskId,
    detail.title,
    detail.status,
    detail.mode,
    detail.effort,
    detail.model,
    detail.permission,
    detail.runCount ?? 1,
    Math.floor(safeNum(detail.durationMs) / 1000),
    leadSteps,
    safeNum(detail.toolCallsCount),
  ]);
  if (force || headerSig !== lastRenderedHeaderSig) {
    lastRenderedHeaderSig = headerSig;
    const permCls = detail.permission === "danger-full-access" ? "pill pill-warn" : "pill";
    const runText = (detail.runCount ?? 1) > 1 ? `<span>已续跑 ${safeNum(detail.runCount)} 轮</span>` : "";
    refs.detailHeaderEl.classList.remove("hidden");
    refs.detailHeaderEl.innerHTML = `
      <div class="detail-title-row">
        <h3 class="detail-title">${escapeHtml(detail.title)}</h3>
        <div class="actions">
          <span class="${permCls}" title="目录权限">${escapeHtml(permissionLabel(detail.permission))}</span>
          <span class="${statusPillClass(detail.status)}">${escapeHtml(statusLabel(detail.status))}</span>
          ${
            detail.status === "running"
              ? `<button type="button" class="danger" data-action="kill" data-id="${escapeHtml(detail.taskId)}">终止任务</button>`
              : ""
          }
        </div>
      </div>
      <div class="detail-sub">
        <span>编号 <code>${escapeHtml(detail.taskId)}</code></span>
        <span>模型 <strong>${escapeHtml(detail.model)}</strong></span>
        <span>模式：<strong>${escapeHtml(modeLabel(detail.mode))}</strong></span>
        <span>强度：<strong>${escapeHtml(effortLabel(detail.effort))}</strong></span>
        ${runText}
        <span>耗时 ${formatDuration(detail.durationMs)}</span>
        <span>Lead ${leadSteps} 步 · ${safeNum(detail.toolCallsCount)} 次工具</span>
      </div>
    `;
  }

  // 2) Tab 栏独立局部更新（复用固定按钮节点，避免横向滚动位置重置与键盘焦点丢失）
  const agentsCount = detail.agentTree?.length ?? 0;
  const collabBadge =
    detail.teamTasksCount > 0
      ? ` (${agentsCount > 0 ? `${agentsCount} 节点 · ` : ""}看板 ${safeNum(detail.teamCompletedCount)}/${safeNum(detail.teamTasksCount)})`
      : agentsCount > 1
        ? ` (${agentsCount} 节点)`
        : detail.subagentsCount > 0
          ? ` (${safeNum(detail.subagentsCount) + 1} 节点)`
          : "";
  const tabsSig = JSON.stringify([
    detail.taskId,
    state.activeTab,
    detail.timeline.length,
    collabBadge,
  ]);
  if (force || tabsSig !== lastRenderedTabsSig) {
    const activeTabChanged = lastRenderedActiveTab !== state.activeTab;
    lastRenderedTabsSig = tabsSig;
    lastRenderedActiveTab = state.activeTab;
    refs.detailTabsEl.classList.remove("hidden");
    if (refs.detailTabsEl.children.length === 0) {
      refs.detailTabsEl.innerHTML = `
        <button type="button" class="tab" data-tab="result">结论与文件</button>
        <button type="button" class="tab" data-tab="timeline">实时时间线 (0)</button>
        <button type="button" class="tab" data-tab="teams">协作与拓扑</button>
        <button type="button" class="tab" data-tab="logs">任务书与日志</button>
      `;
    }
    const tabLabels: Record<DetailTab, string> = {
      result: "结论与文件",
      timeline: `实时时间线 (${detail.timeline.length})`,
      teams: `协作与拓扑${collabBadge}`,
      logs: "任务书与日志",
    };
    let activeTabBtn: HTMLElement | null = null;
    for (const child of Array.from(refs.detailTabsEl.children)) {
      const btn = child as HTMLElement;
      const t = btn.dataset.tab as DetailTab | undefined;
      if (!t || !(t in tabLabels)) continue;
      if (btn.textContent !== tabLabels[t]) {
        btn.textContent = tabLabels[t];
      }
      const isActive = state.activeTab === t;
      btn.classList.toggle("active", isActive);
      if (isActive) activeTabBtn = btn;
    }
    if (activeTabChanged && activeTabBtn) {
      activeTabBtn.scrollIntoView({ inline: "nearest", block: "nearest" });
    }
  }

  // 3) 详情主体按当前 Tab 构造精确签名（仅在同任务同 Tab 按住/拖选/防抖窗口/浮条活跃时暂缓非强制重绘）
  const bodySig = computeDetailBodySignature(detail);
  const bodyOwnerChanged =
    lastRenderedBodyTaskId !== detail.taskId || lastRenderedBodyTab !== state.activeTab;
  if (force || bodyOwnerChanged || bodySig !== lastRenderedBodySig) {
    const selectionBusy =
      !force &&
      !bodyOwnerChanged &&
      (isPointerHeldInDetail ||
        isPointerSelectingDetail ||
        isSelectionSyncPending ||
        activeSelectionQuote?.taskId === detail.taskId ||
        (selectionDebounceTimer !== undefined && Boolean(getDetailSelectionRange())));
    if (selectionBusy) {
      pendingDeferredBodyRefresh = true;
    } else {
      pendingDeferredBodyRefresh = false;
      if (force || bodyOwnerChanged) {
        clearDetailSelection();
        hideQuotePopover();
      }
      lastRenderedBodySig = bodySig;
      lastRenderedBodyTaskId = detail.taskId;
      lastRenderedBodyTab = state.activeTab;
      const prevScrollTop = refs.detailBodyEl.scrollTop;
      const nearBottom =
        refs.detailBodyEl.scrollHeight - refs.detailBodyEl.scrollTop - refs.detailBodyEl.clientHeight <
        40;

      refs.detailBodyEl.innerHTML = renderDetailBodyHtml(detail);

      if (state.activeTab === "timeline" && detail.status === "running" && nearBottom) {
        refs.detailBodyEl.scrollTop = refs.detailBodyEl.scrollHeight;
      } else {
        refs.detailBodyEl.scrollTop = prevScrollTop;
      }
    }
  }

  // 4) 底部 DSH 同款遥测状态栏独立刷新
  updateTelemetryBar(detail, force);

  // 5) 独立控制底部追问栏显隐（不销毁输入框，绝不中断中文输入法）
  const canFollowup = Boolean(detail.sessionId) && detail.status !== "running";
  const followupVisibilityChanged =
    lastFollowupCanShow !== null && lastFollowupCanShow !== canFollowup;
  lastFollowupCanShow = canFollowup;
  refs.followupForm.classList.toggle("hidden", !canFollowup);
  if (!canFollowup) {
    // 外部续跑使任务进入 running 时清空上一轮遗留引用，避免完成后旧胶囊复活
    if (state.dshQuoteTaskId === detail.taskId && state.dshQuotes.length > 0) {
      state.dshQuotes = [];
      renderFollowupQuotes();
    }
  } else if (detail.sessionId) {
    updateFollowupPlaceholder(detail);
  }
  if (followupVisibilityChanged && activeSelectionQuote?.taskId === detail.taskId) {
    window.requestAnimationFrame(() => updateQuotePopoverFromSelection());
  }
}

function computeDetailBodySignature(detail: TaskDetail): string {
  if (state.activeTab === "result") {
    return JSON.stringify([
      "result",
      detail.taskId,
      detail.status,
      detail.result.length,
      detail.result.slice(-80),
      detail.error ?? "",
      detail.lastActivity,
      detail.sessionId ?? "",
      detail.conversationId ?? "",
      detail.conversationTitle ?? "",
      detail.model,
      detail.provider,
      detail.permission,
      detail.changedFilesTotal ?? detail.changedFiles.length,
      detail.changedFiles,
      detail.usage,
      detail.detailTruncated ?? false,
      state.canMessage,
      state.canUpdateContext,
    ]);
  }
  if (state.activeTab === "timeline") {
    return JSON.stringify([
      "timeline",
      detail.taskId,
      detail.timeline.map((i) => [
        i.id,
        i.kind,
        i.toolStatus ?? "",
        i.text?.length ?? 0,
        i.resultPreview?.length ?? 0,
      ]),
    ]);
  }
  if (state.activeTab === "teams") {
    return JSON.stringify([
      "teams",
      detail.taskId,
      detail.mode,
      state.selectedAgentId ?? "",
      (detail.agentTree ?? []).map((n) => {
        const lastEv = n.recentEvents[n.recentEvents.length - 1];
        return [
          n.sessionId,
          n.parentSessionId ?? "",
          n.name,
          n.label ?? "",
          n.status,
          n.totalSteps,
          n.toolCallsCount,
          n.usage.totalTokens,
          n.tokPerSec ?? null,
          n.contextPct ?? null,
          n.lastActivity,
          n.recentEvents.length,
          lastEv ? `${lastEv.ts ?? 0}:${lastEv.title}:${lastEv.detail ?? ""}` : "",
        ];
      }),
      detail.teamTasks.map((t) => [
        t.id,
        t.subject,
        t.status,
        t.owner ?? "",
        t.revision ?? 0,
        t.blockedBy ?? [],
      ]),
      detail.subagents.map((s) => [s.callId, s.name, s.description ?? ""]),
    ]);
  }
  return JSON.stringify([
    "logs",
    detail.taskId,
    detail.prompt.length,
    detail.promptHistory?.length ?? 0,
    detail.stderrTail.length,
    detail.stderrTail.slice(-160),
  ]);
}

function renderDetailBodyHtml(detail: TaskDetail): string {
  if (state.activeTab === "result") {
    const totalFiles = detail.changedFilesTotal ?? detail.changedFiles.length;
    const filesLabel =
      totalFiles > detail.changedFiles.length
        ? `改动文件 (${detail.changedFiles.length}/${totalFiles}，仅受控编辑工具)`
        : `改动文件 (${totalFiles}，仅受控编辑工具)`;
    const filesHtml =
      detail.changedFiles.length > 0
        ? `
          <div class="section">
            <div class="section-head"><span>${escapeHtml(filesLabel)}</span><span>点击在侧边栏打开</span></div>
            <div class="section-body file-list">
              ${detail.changedFiles
                .map(
                  (f) =>
                    `<button type="button" class="file-btn" data-open-file="${escapeHtml(f)}" title="${escapeHtml(f)}">${escapeHtml(f)}</button>`,
                )
                .join("")}
            </div>
          </div>`
        : "";

    const errorHtml = detail.error
      ? `<div class="section"><div class="section-head"><span style="color:var(--err-fg)">错误信息</span></div><div class="section-body"><pre class="code-box">${escapeHtml(detail.error)}</pre></div></div>`
      : "";

    const resultContent = detail.result
      ? `<div class="prose">${escapeHtml(detail.result)}</div>`
      : detail.status === "running"
        ? `<div style="color:var(--fg-2)">正在执行：${escapeHtml(detail.lastActivity)}（可切换到「实时时间线」查看推理与工具调用）</div>`
        : `<div style="color:var(--fg-2)">暂无最终文本输出</div>`;

    const actionButtons = [
      state.canMessage
        ? `<button type="button" class="primary" data-action="send-chat">发给主对话</button>`
        : "",
      state.canUpdateContext
        ? `<button type="button" data-action="attach-ctx">附着到下轮上下文</button>`
        : "",
      detail.sessionId
        ? `<button type="button" data-action="copy-session" data-session="${escapeHtml(detail.sessionId)}">复制会话 ID</button>`
        : "",
    ]
      .filter(Boolean)
      .join("");

    const reasoningPill =
      detail.usage.reasoningTokens > 0
        ? `<span class="pill">思考 ${formatTokens(detail.usage.reasoningTokens)}</span>`
        : "";

    return `
      ${errorHtml}
      <div class="section">
        <div class="section-head">
          <span>最终输出${detail.detailTruncated ? "（过长已自动裁剪）" : ""}</span>
          <div class="actions">${actionButtons}</div>
        </div>
        <div class="section-body">${resultContent}</div>
      </div>
      ${filesHtml}
      <div class="section">
        <div class="section-head"><span>运行指标</span></div>
        <div class="section-body">
          <div class="card-meta" style="margin-top:0">
            <span class="pill">模型 ${escapeHtml(detail.model)}</span>
            <span class="pill">供应商 ${escapeHtml(detail.provider)}</span>
            <span class="pill">权限 ${escapeHtml(permissionLabel(detail.permission))}</span>
            <span class="pill">输入 ${formatTokens(detail.usage.inputTokens)}</span>
            <span class="pill">缓存命中 ${formatTokens(detail.usage.cacheReadTokens)}</span>
            <span class="pill">输出 ${formatTokens(detail.usage.outputTokens)}</span>
            ${reasoningPill}
          </div>
          <div style="margin-top:8px;display:flex;flex-direction:column;gap:4px;">
            <div class="kv-line">
              <span class="kv-label">工作目录</span>
              <code class="code-ellipsis" title="${escapeHtml(detail.cwd)}">${escapeHtml(detail.cwd)}</code>
            </div>
            ${
              detail.conversationId
                ? `<div class="kv-line"><span class="kv-label">所属对话</span><code class="code-ellipsis" title="${escapeHtml(`${detail.conversationTitle || detail.conversationId} (${detail.conversationId})`)}">${escapeHtml(detail.conversationTitle || detail.conversationId)}</code></div>`
                : ""
            }
            ${
              detail.sessionId
                ? `<div class="kv-line"><span class="kv-label">会话 ID</span><code class="code-ellipsis" title="${escapeHtml(detail.sessionId)}">${escapeHtml(detail.sessionId)}</code></div>`
                : ""
            }
          </div>
        </div>
      </div>
    `;
  }

  if (state.activeTab === "timeline") {
    if (detail.timeline.length === 0) {
      return `<div class="welcome-wrap"><div style="color:var(--fg-2)">尚无推理与工具事件</div></div>`;
    }
    const items = detail.timeline
      .map((item) => {
        const stepTag = item.step ? `第 ${safeNum(item.turn ?? 1)} 轮 · 第 ${safeNum(item.step)} 步` : "";
        const dKey = `${detail.taskId}:${item.id}`;
        const isOpen = state.expandedDetails.has(dKey);

        if (item.kind === "status") {
          return `
            <div class="tl-divider">
              <span class="tl-divider-label" title="${escapeHtml(item.text ?? "")}">${escapeHtml(item.text ?? "")}</span>
            </div>
          `;
        }
        if (item.kind === "thinking") {
          return `
            <div class="tl-item">
              <details data-detail-key="${escapeHtml(dKey)}"${isOpen ? " open" : ""}>
                <summary>思考过程 · ${escapeHtml(stepTag)}（${item.text?.length ?? 0} 字）</summary>
                <div class="tl-preview">${escapeHtml(item.text ?? "")}</div>
              </details>
            </div>
          `;
        }
        if (item.kind === "tool_call") {
          const stClass =
            item.toolStatus === "running"
              ? "pill pill-running"
              : item.toolStatus === "error"
                ? "pill pill-failed"
                : "pill pill-completed";
          const stText =
            item.toolStatus === "running"
              ? "执行中"
              : item.toolStatus === "error"
                ? "失败"
                : "完成";
          const resKey = `${dKey}:res`;
          const resOpen = state.expandedDetails.has(resKey);
          return `
            <div class="tl-item">
              <div class="tl-head">
                <span class="tl-tool">${escapeHtml(item.tool ?? "tool")}</span>
                <span class="${stClass}">${stText}</span>
              </div>
              ${item.inputPreview ? `<div class="tl-preview">${escapeHtml(item.inputPreview)}</div>` : ""}
              ${
                item.resultPreview
                  ? `<details style="margin-top:6px" data-detail-key="${escapeHtml(resKey)}"${resOpen ? " open" : ""}><summary>查看返回结果</summary><div class="tl-preview">${escapeHtml(item.resultPreview)}</div></details>`
                  : ""
              }
            </div>
          `;
        }
        if (item.kind === "error") {
          return `
            <div class="tl-item" style="border-color:var(--err-fg)">
              <div class="tl-head"><span style="color:var(--err-fg);font-weight:600">运行错误</span></div>
              <div class="tl-preview">${escapeHtml(item.text ?? "")}</div>
            </div>
          `;
        }
        return `
          <div class="tl-item">
            <div class="tl-head"><span>阶段输出 · ${escapeHtml(stepTag)}</span></div>
            <div class="prose" style="margin-top:5px">${escapeHtml(item.text ?? "")}</div>
          </div>
        `;
      })
      .join("");
    return `<div class="timeline">${items}</div>`;
  }

  if (state.activeTab === "teams") {
    return renderCollabAndTopologyHtml(detail);
  }

  const promptSections =
    detail.promptHistory && detail.promptHistory.length > 1
      ? detail.promptHistory
          .map(
            (p) => `
          <div class="section">
            <div class="section-head"><span>第 ${safeNum(p.run)} 轮任务书</span></div>
            <div class="section-body"><pre class="code-box">${escapeHtml(p.prompt)}</pre></div>
          </div>`,
          )
          .join("")
      : `
        <div class="section">
          <div class="section-head"><span>原始任务书</span></div>
          <div class="section-body"><pre class="code-box">${escapeHtml(detail.prompt)}</pre></div>
        </div>`;

  return `
    ${promptSections}
    <div class="section">
      <div class="section-head"><span>标准错误诊断日志 (stderr)</span></div>
      <div class="section-body"><pre class="code-box">${escapeHtml(detail.stderrTail || "（无错误日志）")}</pre></div>
    </div>
  `;
}

// ── 事件绑定 ────────────────────────────────────────────────────────────────
function bindEvents(root: HTMLElement) {
  root.addEventListener("click", (e) => {
    const rawTarget = e.target as HTMLElement;
    const target = rawTarget.closest(
      "[data-action], [data-tab], [data-select-id], [data-open-file], [data-seg], [data-agent-id], [data-conv-filter], [data-cwd-filter]",
    ) as HTMLElement | null;
    if (!target) return;

    // 仅拦截双击浮条按钮后第二击穿透误触底层任务卡/操作按钮，不阻断合法单击或键盘激活
    if (
      !refs.quotePopoverEl.contains(target) &&
      e.detail >= 2 &&
      Date.now() - lastQuoteActionAt < 450
    ) {
      e.stopPropagation();
      return;
    }

    if (target.dataset.convFilter !== undefined) {
      e.stopPropagation();
      const nextConv = target.dataset.convFilter || null;
      if (state.convFilter === nextConv) return;
      state.convFilter = nextConv;
      // 切换对话时清空目录子筛选，避免旧对话目录导致目标对话短暂显示空列表
      state.cwdFilter = null;
      state.cwdBuckets = [];
      reconcileSelectionAndFilter();
      updateTopbar();
      updateTaskList(true);
      updateDetailArea(true);
      void refreshAll(false);
      return;
    }

    if (target.dataset.cwdFilter !== undefined) {
      e.stopPropagation();
      const nextFilter = target.dataset.cwdFilter || null;
      const curNorm = state.cwdFilter ? normalizeCwdUi(state.cwdFilter) : null;
      const nextNorm = nextFilter ? normalizeCwdUi(nextFilter) : null;
      if (curNorm === nextNorm) return;
      state.cwdFilter = nextFilter;
      reconcileSelectionAndFilter();
      updateTopbar();
      updateTaskList(true);
      updateDetailArea(true);
      // 主动向服务端按目标 cwd 拉取列表，解决超过 50 条任务时较早项目任务被截断的问题
      void refreshAll(false);
      return;
    }

    const agentId = target.dataset.agentId;
    if (agentId) {
      e.stopPropagation();
      // 事件日志区内单击/双击选词绝不折叠节点
      if (rawTarget.closest(".topo-events")) return;
      if (topoToggleTimer) {
        window.clearTimeout(topoToggleTimer);
        topoToggleTimer = undefined;
      }
      // 双击/三击或拖选文本时不误触展开/折叠并销毁选区
      if (e.detail > 1 || getDetailSelectionRange()) return;
      const targetTaskId = state.selectedTaskId;
      topoToggleTimer = window.setTimeout(() => {
        topoToggleTimer = undefined;
        if (
          state.activeTab !== "teams" ||
          state.selectedTaskId !== targetTaskId ||
          isPointerHeldInDetail ||
          isPointerSelectingDetail ||
          Boolean(activeSelectionQuote) ||
          Boolean(getDetailSelectionRange())
        ) {
          return;
        }
        state.selectedAgentId = state.selectedAgentId === agentId ? null : agentId;
        updateDetailArea(true);
      }, 200);
      return;
    }

    const seg = target.dataset.seg;
    if (seg) {
      e.stopPropagation();
      const val = target.dataset.val ?? "";
      if (seg === "mode") state.draft.mode = val as WorkerMode;
      else if (seg === "effort") state.draft.effort = val as ReasoningEffort;
      else if (seg === "permission") state.draft.permission = val as PermissionMode;
      else if (seg === "model") {
        state.draft.provider = target.dataset.provider ?? "deepseek-official";
        state.draft.model = val || "deepseek-flash";
        state.showAllModels = false;
      }
      renderSpawnSegments();
      return;
    }

    const action = target.dataset.action;
    if (action) {
      e.stopPropagation();
      void handleAction(action, target);
      return;
    }

    const tab = target.dataset.tab as DetailTab | undefined;
    if (tab) {
      if (topoToggleTimer) {
        window.clearTimeout(topoToggleTimer);
        topoToggleTimer = undefined;
      }
      state.activeTab = tab;
      updateDetailArea(true);
      return;
    }

    const openFile = target.dataset.openFile;
    if (openFile) {
      void openWorkspaceFile(openFile);
      return;
    }

    const selectId = target.dataset.selectId;
    if (selectId && selectId !== state.selectedTaskId) {
      selectTask(selectId);
      updateTaskList(true);
      updateDetailArea(true);
      void refreshDetail(selectId);
    }
  });

  // 持久化记住用户手动展开/折叠的 <details> 状态
  refs.detailBodyEl.addEventListener(
    "toggle",
    (e) => {
      const el = e.target as HTMLDetailsElement;
      if (el.tagName !== "DETAILS") return;
      const key = el.dataset.detailKey;
      if (!key) return;
      if (el.open) state.expandedDetails.add(key);
      else state.expandedDetails.delete(key);
    },
    true,
  );

  refs.spawnDrawer.addEventListener("submit", (e) => {
    e.preventDefault();
    void handleSpawnSubmit();
  });

  refs.followupForm.addEventListener("submit", (e) => {
    e.preventDefault();
    void handleFollowupSubmit();
  });

  // 划词 Quote 浮条交互：点击浮条按钮时阻止默认 mousedown，保留选区并取消挂起防抖
  refs.quotePopoverEl.addEventListener("mousedown", (e) => {
    e.preventDefault();
    cancelSelectionDebounce();
  });

  refs.detailBodyEl.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    // 所有主键按住详情区期间均暂缓轮询重建 DOM，防止按住按钮/summary 期间 click 被吞
    isPointerHeldInDetail = true;
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest("button, input, textarea, summary, select")) {
      if (targetEl.closest("button")) {
        clearDetailSelection();
      }
      hideQuotePopover(false);
      return;
    }
    isPointerSelectingDetail = true;
    hideQuotePopover(false);
  });

  document.addEventListener("pointerdown", (e) => {
    const target = e.target as Node | null;
    if (!target) return;
    if (refs.quotePopoverEl.contains(target) || refs.detailBodyEl.contains(target)) return;
    if (activeSelectionQuote) {
      hideQuotePopover(true);
    }
  });

  const finishPointerSelection = (syncPopover: boolean) => {
    if (!isPointerHeldInDetail && !isPointerSelectingDetail) return;
    const wasSelecting = isPointerSelectingDetail;
    isPointerHeldInDetail = false;
    isPointerSelectingDetail = false;

    if (wasSelecting) {
      if (syncPopover) {
        isSelectionSyncPending = true;
        window.setTimeout(() => {
          isSelectionSyncPending = false;
          updateQuotePopoverFromSelection();
        }, 0);
      } else {
        isSelectionSyncPending = false;
        hideQuotePopover(true);
      }
    } else if (pendingDeferredBodyRefresh) {
      // 交互控件点击延后 1 帧再 flush，保证 click 与 <details> toggle 事件均完成后再重绘
      window.requestAnimationFrame(() => {
        if (
          !isPointerHeldInDetail &&
          !isPointerSelectingDetail &&
          !isSelectionSyncPending &&
          !activeSelectionQuote &&
          pendingDeferredBodyRefresh
        ) {
          pendingDeferredBodyRefresh = false;
          updateDetailArea();
        }
      });
    }
  };

  document.addEventListener("pointerup", () => finishPointerSelection(true));
  document.addEventListener("mouseup", () => finishPointerSelection(true));
  document.addEventListener("pointercancel", () => finishPointerSelection(false));
  document.addEventListener("dragend", () => finishPointerSelection(false));

  document.addEventListener("selectionchange", () => {
    if (isPointerSelectingDetail || isSelectionSyncPending) return;
    cancelSelectionDebounce();
    selectionDebounceTimer = window.setTimeout(() => {
      selectionDebounceTimer = undefined;
      updateQuotePopoverFromSelection();
    }, 90);
  });

  // capture=true 以同时捕获 .tl-preview 等内部独立滚动容器的滚动事件
  refs.detailBodyEl.addEventListener(
    "scroll",
    () => {
      if (activeSelectionQuote) hideQuotePopover(true);
    },
    { passive: true, capture: true },
  );

  window.addEventListener("resize", () => {
    if (activeSelectionQuote) hideQuotePopover(true);
  });

  window.addEventListener("blur", () => {
    if (topoToggleTimer) {
      window.clearTimeout(topoToggleTimer);
      topoToggleTimer = undefined;
    }
    if (isPointerHeldInDetail || isPointerSelectingDetail || isSelectionSyncPending || activeSelectionQuote) {
      isPointerHeldInDetail = false;
      isPointerSelectingDetail = false;
      isSelectionSyncPending = false;
      hideQuotePopover(true);
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (
      activeSelectionQuote ||
      isPointerHeldInDetail ||
      isPointerSelectingDetail ||
      isSelectionSyncPending ||
      getDetailSelectionRange()
    ) {
      e.preventDefault();
      isPointerHeldInDetail = false;
      isPointerSelectingDetail = false;
      isSelectionSyncPending = false;
      clearDetailSelection();
      hideQuotePopover(true);
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (pollTimer) {
        window.clearTimeout(pollTimer);
        pollTimer = undefined;
      }
    } else if (state.connected) {
      void refreshAll(false);
    }
  });
}

// ── 工具调用与轮询 ──────────────────────────────────────────────────────────
function showToast(msg: string) {
  refs.toastEl.textContent = msg;
  refs.toastEl.classList.remove("hidden");
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    refs.toastEl.classList.add("hidden");
  }, 2400);
}

async function callAppTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<T | null> {
  if (!state.connected) return null;
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) {
    const errText =
      res.content?.[0] && "text" in res.content[0] ? String(res.content[0].text) : "调用失败";
    throw new Error(errText);
  }
  return ((res as { structuredContent?: unknown }).structuredContent ?? null) as T | null;
}

async function refreshAll(showToastOnDone = false) {
  if (!state.connected) return;
  if (state.pollingBusy) {
    state.refreshQueued = true;
    return;
  }
  state.pollingBusy = true;
  let needUnfilteredReload = false;
  const reqConv = state.convFilter;
  const reqCwd = state.cwdFilter;
  const reqEpoch = listMutationEpoch;
  try {
    const queryArgs: Record<string, unknown> = { limit: 100 };
    if (reqCwd) queryArgs.cwd = reqCwd;
    if (reqConv) queryArgs.conversation_id = reqConv;
    const data = await callAppTool<{
      diagnostics: Diagnostics;
      tasks: TaskSummary[];
      conversationBuckets?: ConversationBucket[];
      cwdBuckets?: CwdBucket[];
    }>("app_list_tasks", queryArgs);

    state.consecutivePollErrors = 0;
    state.pollWarning = null;

    // 若请求在途期间用户切换了筛选条件或刚新建/变更任务，丢弃过时快照并立即补拉最新列表
    if (state.convFilter !== reqConv || state.cwdFilter !== reqCwd || listMutationEpoch !== reqEpoch) {
      state.refreshQueued = true;
      return;
    }

    if (data) {
      state.diagnostics = data.diagnostics;
      state.tasks = data.tasks;
      state.conversationBuckets = Array.isArray(data.conversationBuckets)
        ? data.conversationBuckets
        : [];
      state.cwdBuckets = Array.isArray(data.cwdBuckets) ? data.cwdBuckets : [];
      hasLoadedServerList = true;
      if (reqConv === null && reqCwd === null) {
        pruneStaleTaskUiCaches(data.tasks, data.diagnostics?.totalCount);
      }
      syncModelSegments();
      needUnfilteredReload = reconcileSelectionAndFilter();
    }
    updateTopbar();
    updateTaskList();
    let detailOk = true;
    if (state.selectedTaskId) {
      detailOk = await refreshDetail(state.selectedTaskId, { force: showToastOnDone });
    } else {
      updateDetailArea(showToastOnDone);
    }
    if (showToastOnDone) {
      showToast(detailOk ? "已刷新" : `刷新详情失败：${state.detailError ?? "未知错误"}`);
    }
  } catch (err) {
    state.consecutivePollErrors += 1;
    const errMsg = err instanceof Error ? err.message : String(err);
    if (state.consecutivePollErrors >= 3) {
      state.pollWarning = `与 DSH Workers 通信连续失败 (${state.consecutivePollErrors} 次)：${errMsg}`;
      updateTopbar();
    }
    if (showToastOnDone) {
      showToast(`刷新失败：${errMsg}`);
    }
  } finally {
    state.pollingBusy = false;
    if (needUnfilteredReload || state.refreshQueued) {
      state.refreshQueued = false;
      void refreshAll(false);
    } else {
      scheduleNextPoll();
    }
  }
}

async function refreshDetail(taskId: string, opts?: { force?: boolean }): Promise<boolean> {
  const seq = ++detailRequestSeq;
  try {
    const data = await callAppTool<{ detail: TaskDetail }>("app_get_task_detail", {
      task_id: taskId,
    });
    if (seq !== detailRequestSeq || state.selectedTaskId !== taskId) return true;
    if (data?.detail) {
      state.detail = data.detail;
      state.detailError = null;
      state.detailLoading = false;
      if (
        state.selectedAgentId &&
        !(data.detail.agentTree ?? []).some((n) => n.sessionId === state.selectedAgentId)
      ) {
        state.selectedAgentId = null;
      }
      updateDetailArea(Boolean(opts?.force));
      return true;
    }
    const hadDetail = Boolean(state.detail && state.detail.taskId === taskId && !state.detailLoading);
    state.detailLoading = false;
    state.detailError = "未获取到任务详情";
    if (!hadDetail) {
      updateDetailArea(true);
    }
    return false;
  } catch (err) {
    if (seq === detailRequestSeq && state.selectedTaskId === taskId) {
      const hadDetail = Boolean(state.detail && state.detail.taskId === taskId && !state.detailLoading);
      state.detailLoading = false;
      state.detailError = err instanceof Error ? err.message : String(err);
      // 已有同任务详情时不强制重建 DOM，避免单次瞬断击穿选区与浮条
      if (!hadDetail) {
        updateDetailArea(true);
      }
    }
    return false;
  }
}

function scheduleNextPoll() {
  if (pollTimer) window.clearTimeout(pollTimer);
  if (document.visibilityState === "hidden") return;
  const hasRunning =
    state.tasks.some((t) => t.status === "running") || (state.diagnostics?.activeCount ?? 0) > 0;
  const delay =
    state.consecutivePollErrors >= 3 ? 10_000 : hasRunning ? 1_200 : 4_500;
  pollTimer = window.setTimeout(() => {
    void refreshAll(false);
  }, delay);
}

/**
 * 将本地绝对路径安全编码为 file:// URI（逐段百分号编码，保留 Windows 盘符冒号）。
 */
function toSafeFileUri(absPath: string): string {
  const normalized = absPath.replaceAll("\\", "/");
  const isWinDrive = /^[a-zA-Z]:\//.test(normalized);
  const parts = normalized.split("/");
  const encoded = parts
    .map((seg, idx) => {
      if (idx === 0 && isWinDrive) return seg;
      return encodeURIComponent(seg);
    })
    .join("/");
  return isWinDrive
    ? `file:///${encoded}`
    : `file://${encoded.startsWith("/") ? encoded : `/${encoded}`}`;
}

async function openWorkspaceFile(absPath: string) {
  const uri = toSafeFileUri(absPath);
  try {
    const sendExtRequest = app.request.bind(app) as (
      req: { method: string; params?: Record<string, unknown> },
      schema: typeof togglePaneResultSchema,
    ) => Promise<{ isError?: boolean }>;
    const result = await sendExtRequest(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      togglePaneResultSchema,
    );
    if (result.isError) {
      showToast("当前视图不支持在侧边栏打开文件");
    }
  } catch {
    showToast("打开文件失败（全局全屏视图无侧边栏）");
  }
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 沙箱 iframe 无 clipboard 权限时降级到临时 textarea 复制
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

async function handleAction(action: string, el: HTMLElement) {
  try {
    if (action === "refresh") {
      await refreshAll(true);
    } else if (action === "toggle-models") {
      state.showAllModels = !state.showAllModels;
      syncModelSegments();
    } else if (action === "toggle-spawn") {
      state.showSpawnDrawer = !state.showSpawnDrawer;
      refs.spawnDrawer.classList.toggle("hidden", !state.showSpawnDrawer);
      if (state.showSpawnDrawer) {
        if (!refs.spawnCwd.value.trim()) {
          const hintCwd = state.cwdFilter ?? state.detail?.cwd ?? state.tasks[0]?.cwd ?? "";
          if (hintCwd) refs.spawnCwd.value = hintCwd;
        }
        renderSpawnSegments();
        refs.spawnTask.focus();
      }
    } else if (action === "reset-filters") {
      state.convFilter = null;
      state.cwdFilter = null;
      state.cwdBuckets = [];
      reconcileSelectionAndFilter();
      updateTopbar();
      updateTaskList(true);
      updateDetailArea(true);
      void refreshAll(false);
    } else if (action === "clear-finished") {
      const clearArgs: Record<string, unknown> = {};
      if (state.cwdFilter) clearArgs.cwd = state.cwdFilter;
      if (state.convFilter) clearArgs.conversation_id = state.convFilter;
      const res = await callAppTool<{ removed: number }>("app_clear_finished", clearArgs);
      listMutationEpoch += 1;
      await refreshAll(false);
      showToast(`已清空 ${res?.removed ?? 0} 条记录`);
    } else if (action === "kill") {
      const id = el.dataset.id;
      if (!id) return;
      await callAppTool("app_kill_task", { task_id: id });
      listMutationEpoch += 1;
      await refreshAll(false);
      showToast("已终止任务");
    } else if (action === "delete") {
      const id = el.dataset.id;
      if (!id) return;
      await callAppTool("app_delete_task", { task_id: id });
      listMutationEpoch += 1;
      await refreshAll(false);
    } else if (action === "send-chat" && state.detail) {
      await sendResultToChat(state.detail);
    } else if (action === "attach-ctx" && state.detail) {
      await attachResultToContext(state.detail);
    } else if (action === "copy-session") {
      const sid = el.dataset.session;
      if (!sid) return;
      const ok = await copyTextSafe(sid);
      showToast(ok ? "已复制会话 ID" : `复制失败，请手动选中：${sid}`);
    } else if (action === "quote-main") {
      await quoteSelectionToMainChat();
    } else if (action === "quote-dsh") {
      quoteSelectionToDshFollowup();
    } else if (action === "remove-dsh-quote") {
      if (state.followupSubmitting) return;
      const qid = el.dataset.quoteId;
      if (!qid) return;
      state.dshQuotes = state.dshQuotes.filter((q) => q.id !== qid);
      renderFollowupQuotes();
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  }
}

async function sendResultToChat(detail: TaskDetail) {
  if (!state.canMessage) return;
  const header = `DSH 任务「${detail.title}」（${detail.taskId}，会话 ${detail.sessionId ?? "无"}）已${statusLabel(detail.status)}：`;
  const body = (detail.result || detail.error || detail.lastActivity).slice(0, 6000);
  const res = await app.sendMessage({
    role: "user",
    content: [{ type: "text", text: `${header}\n\n${body}` }],
  });
  showToast(res.isError ? "宿主拒绝发送消息" : "已回传至主对话");
}

async function attachResultToContext(detail: TaskDetail) {
  if (!state.canUpdateContext) return;
  const cleanTitle = detail.title.replace(/\s+/g, " ").trim();
  const body = detail.result || detail.error || detail.lastActivity;
  await app.updateModelContext({
    content: [
      {
        type: "text",
        text: `# DSH 任务结果：${cleanTitle}\n- task_id: ${detail.taskId}\n- session_id: ${detail.sessionId ?? "无"}\n- status: ${detail.status}\n- changed_files: ${detail.changedFiles.join(", ") || "无"}\n\n${body}`,
        _meta: {
          "com.google.antigravity/ui": {
            label: `DSH: ${cleanTitle}`,
          },
        },
      },
    ],
  });
  showToast("已附着到下条主对话消息（单条替换）");
}

async function handleSpawnSubmit() {
  if (state.spawnSubmitting) return;
  const title = refs.spawnTitle.value.trim();
  const cwd = refs.spawnCwd.value.trim();
  const task = refs.spawnTask.value.trim();
  if (!cwd || !task) return;

  state.spawnSubmitting = true;
  const submitBtn = refs.spawnDrawer.querySelector('button[type="submit"]') as HTMLButtonElement | null;
  if (submitBtn) submitBtn.disabled = true;
  try {
    // 尊重用户当前主动选中的「手动发起 (__unassigned__)」筛选，不强行改归属到 boundConversationId
    const targetConvId =
      state.convFilter === UNASSIGNED_CONVERSATION_ID
        ? undefined
        : state.convFilter ?? state.boundConversationId ?? undefined;
    const targetConvTitle =
      targetConvId && targetConvId === state.boundConversationId
        ? state.boundConversationTitle ?? undefined
        : state.conversationBuckets.find((b) => b.conversationId === targetConvId)?.title;
    const res = await callAppTool<{ task: TaskSummary }>("app_spawn_task", {
      title: title || undefined,
      task,
      cwd,
      mode: state.draft.mode,
      effort: state.draft.effort,
      permission: state.draft.permission,
      provider: state.draft.provider,
      model: state.draft.model,
      conversation_id: targetConvId,
      conversation_title: targetConvTitle,
    });
    state.showSpawnDrawer = false;
    refs.spawnDrawer.classList.add("hidden");
    refs.spawnTitle.value = "";
    refs.spawnTask.value = "";
    if (res?.task?.taskId) {
      listMutationEpoch += 1;
      // 乐观写入当前任务列表，避免提交瞬间在途的旧轮询快照把新任务选中态冲掉
      const idx = state.tasks.findIndex((t) => t.taskId === res.task.taskId);
      if (idx >= 0) state.tasks[idx] = res.task;
      else state.tasks.unshift(res.task);

      const createdConv = res.task.conversationId ?? UNASSIGNED_CONVERSATION_ID;
      if (state.convFilter && state.convFilter !== createdConv) {
        state.convFilter = res.task.conversationId ?? UNASSIGNED_CONVERSATION_ID;
      }
      if (state.cwdFilter && normalizeCwdUi(res.task.cwd) !== normalizeCwdUi(state.cwdFilter)) {
        state.cwdFilter = res.task.cwd;
      }
      selectTask(res.task.taskId);
      state.activeTab = "timeline";
      updateTopbar();
      updateTaskList(true);
      updateDetailArea(true);
    }
    await refreshAll(false);
    showToast("任务已启动");
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    state.spawnSubmitting = false;
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function handleFollowupSubmit() {
  if (state.followupSubmitting) return;
  const detail = state.detail;
  const prompt = refs.followupInput.value.trim();
  if (!detail?.sessionId) return;
  if (detail.status === "running") {
    showToast("当前任务执行中，请等待结束后再继续执行");
    return;
  }
  if (!prompt) {
    refs.followupInput.focus();
    if (state.dshQuoteTaskId === detail.taskId && state.dshQuotes.length > 0) {
      showToast("请输入针对引用片段的问题或修改要求");
    }
    return;
  }

  const submitTaskId = detail.taskId;
  const activeQuotes = state.dshQuoteTaskId === submitTaskId ? [...state.dshQuotes] : [];
  const submittedQuoteIds = new Set(activeQuotes.map((q) => q.id));
  const finalTask =
    activeQuotes.length > 0
      ? `${activeQuotes
          .map((q, idx) => {
            const label =
              activeQuotes.length > 1
                ? `引用片段 #${idx + 1}（${q.tabName}）`
                : `引用片段（${q.tabName}）`;
            const quoted = formatBlockquote(q.text);
            return `${label}：\n${quoted}`;
          })
          .join("\n\n")}\n\n${prompt}`
      : prompt;

  state.followupSubmitting = true;
  const submitBtn = refs.followupForm.querySelector('button[type="submit"]') as HTMLButtonElement | null;
  if (submitBtn) submitBtn.disabled = true;
  refs.followupInput.disabled = true;
  try {
    // 省略 title，使同 session_id 原地继续同一任务并保留原标题
    const res = await callAppTool<{ task: TaskSummary }>("app_spawn_task", {
      task: finalTask,
      cwd: detail.cwd,
      mode: detail.mode,
      effort: detail.effort,
      permission: detail.permission,
      provider: detail.provider,
      model: detail.model,
      session_id: detail.sessionId,
    });
    if (!res?.task?.taskId) {
      throw new Error("未收到有效任务响应，请重试");
    }
    listMutationEpoch += 1;
    followupDrafts.delete(submitTaskId);
    // 仅当面板仍停留在本次提交的目标任务时，才清理输入框/已提交引用并切换到时间线
    if (state.selectedTaskId === submitTaskId) {
      refs.followupInput.value = "";
      if (state.dshQuoteTaskId === submitTaskId) {
        state.dshQuotes = state.dshQuotes.filter((q) => !submittedQuoteIds.has(q.id));
        renderFollowupQuotes();
      }
      refs.followupForm.classList.add("hidden");
      selectTask(res.task.taskId);
      state.detail = null;
      state.detailLoading = true;
      state.activeTab = "timeline";
      updateDetailArea(true);
    }
    await refreshAll(false);
    showToast("已沿用会话原地继续执行");
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    state.followupSubmitting = false;
    if (submitBtn) submitBtn.disabled = false;
    refs.followupInput.disabled = false;
  }
}

// ── 划词 Quote 浮条（引用到主对话 / 追问当前 DSH） ─────────────────────────
function detailTabLabel(tab: DetailTab): string {
  switch (tab) {
    case "result":
      return "结论与文件";
    case "timeline":
      return "实时时间线";
    case "teams":
      return "协作与拓扑";
    case "logs":
      return "任务书与日志";
    default:
      return "详情";
  }
}

function formatBlockquote(text: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

function sliceUnicode(str: string, maxChars: number): { text: string; truncated: boolean; total: number } {
  const chars = Array.from(str);
  if (chars.length <= maxChars) return { text: str, truncated: false, total: chars.length };
  return { text: chars.slice(0, maxChars).join(""), truncated: true, total: chars.length };
}

function clipQuoteText(raw: string): { text: string; preview: string } {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  const bodySlice = sliceUnicode(normalized, MAX_QUOTE_CHARS);
  const clipped = bodySlice.truncated
    ? `${bodySlice.text}\n…（原选区共 ${bodySlice.total} 字，已截断）`
    : bodySlice.text;
  const singleLine = normalized.replace(/\s+/g, " ").trim();
  const previewSlice = sliceUnicode(singleLine, 36);
  const preview = previewSlice.truncated ? `${previewSlice.text}…` : previewSlice.text;
  return { text: clipped, preview };
}

function cancelSelectionDebounce() {
  if (selectionDebounceTimer) {
    window.clearTimeout(selectionDebounceTimer);
    selectionDebounceTimer = undefined;
  }
}

function clearDetailSelection() {
  if (!refs?.detailBodyEl) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
  const common = sel.getRangeAt(0).commonAncestorContainer;
  const commonEl = common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
  if (commonEl && refs.detailBodyEl.contains(commonEl)) {
    sel.removeAllRanges();
  }
}

function getDetailSelectionRange(): Range | null {
  if (!refs?.detailBodyEl) return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const common = range.commonAncestorContainer;
  const commonEl = common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
  if (!commonEl || !refs.detailBodyEl.contains(commonEl)) return null;
  if (commonEl.closest(".welcome-wrap")) return null;

  const isInteractiveNode = (node: Node | null): boolean => {
    if (!node) return false;
    const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    return Boolean(el?.closest("button, input, textarea, summary, select"));
  };
  if (isInteractiveNode(range.startContainer) && isInteractiveNode(range.endContainer)) {
    return null;
  }

  const raw = sel.toString().replace(/\r\n?/g, "\n").trim();
  if (!raw) return null;
  return range;
}

interface VisibleRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

function getVisibleSelectionRect(range: Range, bodyRect: DOMRect): VisibleRect | null {
  const visBodyTop = Math.max(bodyRect.top, 0);
  const visBodyBottom = Math.min(bodyRect.bottom, window.innerHeight);
  const visBodyLeft = Math.max(bodyRect.left, 0);
  const visBodyRight = Math.min(bodyRect.right, window.innerWidth);
  if (visBodyBottom <= visBodyTop || visBodyRight <= visBodyLeft) return null;

  const clientRects = Array.from(range.getClientRects()).filter(
    (r) => r.width > 0 || r.height > 0,
  );
  const candidates = clientRects.length > 0 ? clientRects : [range.getBoundingClientRect()];

  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;

  for (const r of candidates) {
    if (r.width === 0 && r.height === 0) continue;
    const iTop = Math.max(r.top, visBodyTop);
    const iBottom = Math.min(r.bottom, visBodyBottom);
    const iLeft = Math.max(r.left, visBodyLeft);
    const iRight = Math.min(r.right, visBodyRight);
    if (iBottom <= iTop || iRight <= iLeft) continue;
    if (iTop < top) top = iTop;
    if (iBottom > bottom) bottom = iBottom;
    if (iLeft < left) left = iLeft;
    if (iRight > right) right = iRight;
  }

  if (!Number.isFinite(top) || !Number.isFinite(bottom)) return null;
  return { top, bottom, left, right };
}

function hideQuotePopover(flushDeferred = false) {
  cancelSelectionDebounce();
  activeSelectionQuote = null;
  if (refs?.quotePopoverEl) {
    refs.quotePopoverEl.classList.add("hidden");
    refs.quotePopoverEl.style.visibility = "";
    refs.quotePopoverEl.style.left = "";
    refs.quotePopoverEl.style.top = "";
  }
  if (
    flushDeferred &&
    pendingDeferredBodyRefresh &&
    !isPointerHeldInDetail &&
    !isPointerSelectingDetail &&
    !isSelectionSyncPending
  ) {
    pendingDeferredBodyRefresh = false;
    updateDetailArea();
  }
}

function updateQuotePopoverFromSelection() {
  if (isPointerSelectingDetail || !refs?.quotePopoverEl) return;
  const detail = state.detail;
  if (
    !detail ||
    detail.taskId !== state.selectedTaskId ||
    lastRenderedBodyTaskId !== detail.taskId ||
    lastRenderedBodyTab !== state.activeTab
  ) {
    hideQuotePopover(true);
    return;
  }

  const canQuoteMain = state.canUpdateContext;
  const canQuoteDsh = Boolean(detail.sessionId) && detail.status !== "running";
  if (!canQuoteMain && !canQuoteDsh) {
    hideQuotePopover(true);
    return;
  }

  const range = getDetailSelectionRange();
  if (!range) {
    hideQuotePopover(true);
    return;
  }

  const rawText = window.getSelection()?.toString().replace(/\r\n?/g, "\n").trim() ?? "";
  if (!rawText) {
    hideQuotePopover(true);
    return;
  }

  const bodyRect = refs.detailBodyEl.getBoundingClientRect();
  const visSel = getVisibleSelectionRect(range, bodyRect);
  if (!visSel) {
    hideQuotePopover(true);
    return;
  }

  activeSelectionQuote = {
    taskId: detail.taskId,
    text: rawText,
    tabName: detailTabLabel(state.activeTab),
  };

  const buttons: string[] = [];
  if (canQuoteMain) {
    buttons.push(
      `<button type="button" class="quote-pop-btn" data-action="quote-main" title="附着到下条主对话消息上下文（单条替换）">
        <svg class="quote-pop-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path d="M3.5 6.5A2.5 2.5 0 0 1 6 4h.5v1.5H6a1 1 0 0 0-1 1V7h2v4.5H3.5V6.5Zm6 0A2.5 2.5 0 0 1 12 4h.5v1.5H12a1 1 0 0 0-1 1V7h2v4.5H9.5V6.5Z"/>
        </svg>
        <span>引用到主对话</span>
      </button>`,
    );
  }
  if (canQuoteDsh) {
    buttons.push(
      `<button type="button" class="quote-pop-btn" data-action="quote-dsh" title="引用选中片段并在底部输入框追问当前 DSH Worker">
        <svg class="quote-pop-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M6.5 4.5 3 8l3.5 3.5"/>
          <path d="M3.5 8H10a3 3 0 0 1 3 3v1"/>
        </svg>
        <span>追问当前 DSH</span>
      </button>`,
    );
  }

  const pop = refs.quotePopoverEl;
  pop.innerHTML = buttons.join(`<span class="quote-pop-sep" aria-hidden="true"></span>`);
  // 测量前先归零 inline 坐标，避免历史 left/top 限制 flex-wrap 宽度导致测得错误折行尺寸
  pop.style.left = "0px";
  pop.style.top = "0px";
  pop.style.visibility = "hidden";
  pop.classList.remove("hidden");

  const popRect = pop.getBoundingClientRect();
  const margin = 8;
  const minTop = Math.max(margin, bodyRect.top + 4);
  const maxBottom = Math.min(bodyRect.bottom - 4, window.innerHeight - margin);
  const maxTop = Math.max(minTop, maxBottom - popRect.height);

  // 优先放选区上方；放不下再放下方（且不得越过 detailBodyEl 底边压盖遥测/追问栏）；跨屏长选区则贴在可视选区顶部内侧
  let top: number;
  if (visSel.top - popRect.height - 8 >= minTop) {
    top = visSel.top - popRect.height - 8;
  } else if (visSel.bottom + 8 + popRect.height <= maxBottom) {
    top = visSel.bottom + 8;
  } else {
    top = Math.min(Math.max(minTop, visSel.top + 8), maxTop);
  }

  const anchorCenterX = (visSel.left + visSel.right) / 2;
  const bodyHasRoom = bodyRect.right - bodyRect.left >= popRect.width + margin * 2;
  const minLeft = bodyHasRoom ? Math.max(margin, bodyRect.left + margin) : margin;
  const maxLeft = bodyHasRoom
    ? Math.max(minLeft, Math.min(bodyRect.right, window.innerWidth) - popRect.width - margin)
    : Math.max(margin, window.innerWidth - popRect.width - margin);
  const left = Math.min(Math.max(minLeft, anchorCenterX - popRect.width / 2), maxLeft);

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
  pop.style.visibility = "visible";
}

function updateFollowupPlaceholder(detail: TaskDetail) {
  if (!refs?.followupInput || !detail.sessionId) return;
  const hasQuotes = state.dshQuoteTaskId === detail.taskId && state.dshQuotes.length > 0;
  refs.followupInput.placeholder = hasQuotes
    ? "针对上方引用继续追问或要求修正…"
    : `沿用会话 (${detail.sessionId.slice(0, 18)}…) 继续追问或要求修正…`;
}

function renderFollowupQuotes() {
  if (!refs?.followupQuotesEl) return;
  const valid =
    state.dshQuoteTaskId === state.selectedTaskId && state.dshQuotes.length > 0;
  if (!valid) {
    refs.followupQuotesEl.classList.add("hidden");
    refs.followupQuotesEl.innerHTML = "";
    if (state.detail) updateFollowupPlaceholder(state.detail);
    return;
  }

  refs.followupQuotesEl.classList.remove("hidden");
  refs.followupQuotesEl.innerHTML = state.dshQuotes
    .map((q) => {
      const tipSlice = sliceUnicode(q.text, 320);
      const tooltip = tipSlice.truncated ? `${tipSlice.text}…` : tipSlice.text;
      return `
      <span class="followup-quote-chip" title="${escapeHtml(tooltip)}">
        <span class="followup-quote-icon" aria-hidden="true">❝</span>
        <span class="followup-quote-text">${escapeHtml(q.preview)}</span>
        <button type="button" class="followup-quote-rm" data-action="remove-dsh-quote" data-quote-id="${escapeHtml(q.id)}" title="移除该引用" aria-label="移除该引用">×</button>
      </span>`;
    })
    .join("");
  if (state.detail) updateFollowupPlaceholder(state.detail);
}

function getLatestSelectedText(captured: ActiveSelectionQuote): string {
  if (
    lastRenderedBodyTaskId === captured.taskId &&
    lastRenderedBodyTab === state.activeTab &&
    getDetailSelectionRange()
  ) {
    const live = window.getSelection()?.toString().replace(/\r\n?/g, "\n").trim();
    if (live) return live;
  }
  return captured.text;
}

async function quoteSelectionToMainChat() {
  if (quoteMainSubmitting) return;
  const captured = activeSelectionQuote;
  const detail = state.detail;
  if (!state.canUpdateContext || !captured || !detail || detail.taskId !== captured.taskId) return;

  quoteMainSubmitting = true;
  lastQuoteActionAt = Date.now();
  cancelSelectionDebounce();
  try {
    const cleanTitle = detail.title.replace(/\s+/g, " ").trim();
    const { text, preview } = clipQuoteText(getLatestSelectedText(captured));
    const payload = [
      `引用自 DSH Worker 任务「${cleanTitle}」（task_id: ${detail.taskId}，session_id: ${detail.sessionId ?? "无"}，视图: ${captured.tabName}）：`,
      "",
      formatBlockquote(text),
    ].join("\n");

    await app.updateModelContext({
      content: [
        {
          type: "text",
          text: payload,
          _meta: {
            "com.google.antigravity/ui": {
              label: `引用: ${preview}`,
            },
          },
        },
      ],
    });
    lastQuoteActionAt = Date.now();
    // 仅当选区与目标任务在慢 RPC 期间未切换时才清理选区与浮条，避免误清用户新选区
    if (activeSelectionQuote === captured && state.selectedTaskId === detail.taskId) {
      clearDetailSelection();
      hideQuotePopover(true);
    }
    showToast("已引用到下条主对话消息（单条替换）");
  } finally {
    quoteMainSubmitting = false;
  }
}

function quoteSelectionToDshFollowup() {
  if (quoteMainSubmitting) return;
  const captured = activeSelectionQuote;
  const detail = state.detail;
  if (!captured || !detail || detail.taskId !== captured.taskId) return;
  if (state.followupSubmitting) {
    showToast("正在提交追问，请稍候");
    return;
  }
  if (!detail.sessionId || detail.status === "running") {
    showToast("当前任务执行中或无可用会话，暂不可追问");
    clearDetailSelection();
    hideQuotePopover(true);
    return;
  }

  lastQuoteActionAt = Date.now();
  const { text, preview } = clipQuoteText(getLatestSelectedText(captured));
  if (state.dshQuoteTaskId !== detail.taskId) {
    state.dshQuotes = [];
    state.dshQuoteTaskId = detail.taskId;
  }
  const duplicate = state.dshQuotes.some((q) => q.text === text);
  let limitReached = false;
  if (!duplicate) {
    if (state.dshQuotes.length >= MAX_DSH_QUOTES) {
      limitReached = true;
    } else {
      state.dshQuotes.push({
        id: `q-${++quoteSeq}`,
        text,
        preview,
        tabName: captured.tabName,
      });
    }
  }

  renderFollowupQuotes();
  clearDetailSelection();
  hideQuotePopover(true);
  refs.followupInput.focus();
  if (duplicate) {
    showToast("该片段已在下方追问引用中");
  } else if (limitReached) {
    showToast(`最多同时附带 ${MAX_DSH_QUOTES} 条引用片段`);
  } else {
    showToast("已加入底部 DSH 追问引用");
  }
}

// ── 文本格式化与防御校验辅助 ────────────────────────────────────────────────
function safeNum(v: unknown, fallback = 0): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function safeDotClass(status: string): string {
  return VALID_DOT_STATUSES.has(status) ? status : "cancelled";
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(safeNum(ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem}s`;
}

function formatTokens(n: number): string {
  const val = Math.max(0, safeNum(n));
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(val >= 10_000_000 ? 0 : 1)}M`;
  if (val >= 1000) return `${(val / 1000).toFixed(1)}k`;
  return String(Math.round(val));
}

function formatPct(pct: number): string {
  const clamped = Math.min(100, Math.max(0, safeNum(pct)));
  return clamped > 0 && clamped < 10 ? clamped.toFixed(1) : String(Math.round(clamped));
}

/**
 * 渲染 DSH Desktop 同款底栏遥测条：turns/steps · tok/s | total tok · Cache hit % | Lead 上下文占比圆环。
 */
function updateTelemetryBar(detail: TaskDetail, force: boolean) {
  const tel: TelemetryStats | undefined = detail.telemetry;
  const turns = safeNum(tel?.turns ?? detail.turn);
  const steps = safeNum(tel?.steps ?? detail.totalSteps ?? detail.step);
  const totalSteps = safeNum(tel?.totalStepsAllAgents ?? steps);
  const totalTok = safeNum(tel?.totalTokensAllAgents ?? detail.usage.totalTokens);
  const cacheDenom =
    safeNum(detail.usage.inputTokens) +
    safeNum(detail.usage.cacheReadTokens) +
    safeNum(detail.usage.cacheWriteTokens);
  const cacheHit =
    typeof tel?.cacheHitPct === "number" && Number.isFinite(tel.cacheHitPct)
      ? tel.cacheHitPct
      : cacheDenom > 0
        ? Math.min(100, Math.round((safeNum(detail.usage.cacheReadTokens) / cacheDenom) * 100))
        : undefined;
  const tokPerSec =
    typeof tel?.tokPerSec === "number" && Number.isFinite(tel.tokPerSec) ? tel.tokPerSec : undefined;
  const ctxPct =
    typeof tel?.contextPct === "number" && Number.isFinite(tel.contextPct)
      ? tel.contextPct
      : undefined;
  const ctxUsed =
    typeof tel?.contextUsedTokens === "number" && Number.isFinite(tel.contextUsedTokens)
      ? tel.contextUsedTokens
      : undefined;
  const ctxWin =
    typeof tel?.contextWindow === "number" && Number.isFinite(tel.contextWindow)
      ? tel.contextWindow
      : undefined;
  const totalAgents = Math.max(1, safeNum(tel?.totalAgentsCount ?? detail.agentTree?.length ?? 1, 1));

  const sig = JSON.stringify([
    detail.taskId,
    turns,
    steps,
    totalSteps,
    tokPerSec ?? null,
    totalTok,
    cacheHit ?? null,
    ctxPct ?? null,
    ctxUsed ?? null,
    ctxWin ?? null,
    totalAgents,
  ]);
  if (!force && sig === lastRenderedTelSig) return;
  lastRenderedTelSig = sig;

  refs.telemetryBarEl.classList.remove("hidden");

  const speedPart = tokPerSec !== undefined ? ` · ${tokPerSec} tok/s` : "";
  const cachePart = cacheHit !== undefined ? ` · Cache hit ${cacheHit}%` : "";
  const stepsText =
    totalAgents > 1 && totalSteps > steps
      ? `${turns} turns · Lead ${steps} / 全员 ${totalSteps} steps`
      : `${turns} turns ${steps} steps`;
  const stepsTitle =
    totalAgents > 1
      ? `Lead ${steps} 步 / 全员 ${totalAgents} 个 Agent 合计 ${totalSteps} 步`
      : `共 ${turns} 轮 ${steps} 步`;
  const agentsPart = totalAgents > 1 ? ` · ${totalAgents} agents` : "";
  const tokTitle =
    totalAgents > 1
      ? `全员 ${totalAgents} 个 Agent 累计 Token 与加权缓存命中率`
      : "累计 Token 与缓存命中率";

  const pct = ctxPct ?? 0;
  const radius = 5.5;
  const circ = 2 * Math.PI * radius;
  const dashOffset = circ * (1 - Math.min(100, Math.max(0, pct)) / 100);
  const ringClass = pct >= 90 ? "tel-ring-fg danger" : pct >= 75 ? "tel-ring-fg warn" : "tel-ring-fg";
  const ctxTitle =
    ctxUsed !== undefined && ctxWin !== undefined && ctxWin > 0
      ? `Lead 最近一步 prompt 上下文（不含输出）：${formatTokens(ctxUsed)} / ${formatTokens(ctxWin)} (${formatPct(pct)}%)`
      : "Lead 上下文占用（不含输出）";

  refs.telemetryBarEl.innerHTML = `
    <span class="tel-group" title="${escapeHtml(stepsTitle)}">
      <svg class="tel-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
        <path d="M2.5 11a6 6 0 1 1 11 0" stroke-linecap="round"/>
        <path d="M8 8.5l2.8-2.8" stroke-linecap="round"/>
        <circle cx="8" cy="8.5" r="1" fill="currentColor"/>
      </svg>
      <span>${escapeHtml(stepsText)}${escapeHtml(speedPart)}${escapeHtml(agentsPart)}</span>
    </span>
    <span class="tel-group" title="${escapeHtml(tokTitle)}">
      <svg class="tel-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35">
        <ellipse cx="8" cy="4" rx="5" ry="2"/>
        <path d="M3 4v4c0 1.1 2.24 2 5 2s5-.9 5-2V4"/>
        <path d="M3 8v4c0 1.1 2.24 2 5 2s5-.9 5-2V8"/>
      </svg>
      <span>${formatTokens(totalTok)} tok${escapeHtml(cachePart)}</span>
    </span>
    ${
      ctxPct !== undefined
        ? `
      <span class="tel-group tel-ring-wrap" title="${escapeHtml(ctxTitle)}">
        <svg class="tel-ring" viewBox="0 0 16 16">
          <circle class="tel-ring-bg" cx="8" cy="8" r="${radius}"/>
          <circle class="${ringClass}" cx="8" cy="8" r="${radius}" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}"/>
        </svg>
        <span>${formatPct(pct)}%</span>
      </span>`
        : ""
    }
  `;
}

/**
 * 渲染统一的「协作与拓扑」Tab：
 * 1. 基于 parentSessionId 构建的真实递归 Agents 拓扑树（无末节点多余悬空竖线，点击展开活动流）
 * 2. Teams 共享任务看板（显示完整负责人 owner / 依赖 / 状态）
 */
function renderCollabAndTopologyHtml(detail: TaskDetail): string {
  const tree: AgentTreeNode[] = detail.agentTree ?? [];

  const renderNodeEvents = (node: AgentTreeNode): string => {
    if (state.selectedAgentId !== node.sessionId) return "";
    if (!node.recentEvents.length) {
      return `<div class="topo-events"><span style="font-size:11px;color:var(--fg-3)">暂无近期事件</span></div>`;
    }
    const rows = node.recentEvents
      .slice(-10)
      .map((ev) => {
        const tagCls =
          ev.kind === "error"
            ? "pill pill-failed"
            : ev.kind === "tool"
              ? "tag"
              : "tag tag-teams";
        return `
          <div class="topo-ev-row">
            <span class="${tagCls}">${escapeHtml(ev.title)}</span>
            ${ev.detail ? `<span class="topo-ev-detail" title="${escapeHtml(ev.detail)}">${escapeHtml(ev.detail)}</span>` : ""}
          </div>
        `;
      })
      .join("");
    return `<div class="topo-events">${rows}</div>`;
  };

  const renderNodeCard = (node: AgentTreeNode): string => {
    const selected = state.selectedAgentId === node.sessionId ? " selected" : "";
    const depthTag =
      node.depth === 0
        ? `<span class="tag tag-teams">Lead</span>`
        : `<span class="tag">L${safeNum(node.depth)}</span>`;
    const speedTag =
      typeof node.tokPerSec === "number" && Number.isFinite(node.tokPerSec)
        ? `<span>${node.tokPerSec} tok/s</span>`
        : "";
    const ctxTag =
      typeof node.contextPct === "number" && Number.isFinite(node.contextPct)
        ? `<span>上下文 ${formatPct(node.contextPct)}%</span>`
        : "";
    const nodeSteps = safeNum(node.totalSteps ?? node.step);
    return `
      <div class="topo-node${selected}" data-agent-id="${escapeHtml(node.sessionId)}">
        <div class="topo-node-head">
          <span class="topo-node-name">
            <span class="dot ${safeDotClass(node.status)}"></span>
            <span class="topo-node-title" title="@${escapeHtml(node.name)}">@${escapeHtml(node.name)}</span>
            ${depthTag}
          </span>
          <span class="${statusPillClass(node.status)}">${escapeHtml(statusLabel(node.status))}</span>
        </div>
        ${node.label ? `<div class="topo-node-sub" title="${escapeHtml(node.label)}">${escapeHtml(node.label)}</div>` : ""}
        <div class="topo-node-metrics">
          <span>${nodeSteps} 步</span>
          <span>${safeNum(node.toolCallsCount)} 次工具</span>
          <span>${formatTokens(node.usage.totalTokens)} tok</span>
          ${speedTag}
          ${ctxTag}
          <span style="margin-left:auto;color:var(--fg-2)">${escapeHtml(node.lastActivity)}</span>
        </div>
        ${renderNodeEvents(node)}
      </div>
    `;
  };

  let topologyHtml: string;
  if (tree.length > 0) {
    const nodeSet = new Set(tree.map((n) => n.sessionId));
    const childrenByParent = new Map<string, AgentTreeNode[]>();
    const roots: AgentTreeNode[] = [];

    for (const n of tree) {
      if (n.parentSessionId && nodeSet.has(n.parentSessionId) && n.parentSessionId !== n.sessionId) {
        const list = childrenByParent.get(n.parentSessionId) ?? [];
        list.push(n);
        childrenByParent.set(n.parentSessionId, list);
      } else {
        roots.push(n);
      }
    }

    const visited = new Set<string>();
    const renderBranch = (node: AgentTreeNode): string => {
      if (visited.has(node.sessionId)) return "";
      visited.add(node.sessionId);
      const kids = childrenByParent.get(node.sessionId) ?? [];
      const kidsHtml =
        kids.length > 0
          ? `<div class="topo-children">${kids
              .map((k) => `<div class="topo-child-item">${renderBranch(k)}</div>`)
              .join("")}</div>`
          : "";
      return `<div class="topo-branch-wrap">${renderNodeCard(node)}${kidsHtml}</div>`;
    };

    const renderedParts = roots.map(renderBranch);
    // 兜底渲染可能因循环 parentSessionId 未纳入 roots 的孤立节点，避免静默丢失
    for (const n of tree) {
      if (!visited.has(n.sessionId)) {
        renderedParts.push(renderBranch(n));
      }
    }
    const treeHtml = renderedParts.join("");

    topologyHtml = `
      <div class="section">
        <div class="section-head">
          <span>Agents 拓扑图 (${tree.length} 节点)</span>
          <span>点击节点展开该 Agent 实时活动</span>
        </div>
        <div class="section-body topo-tree">${treeHtml}</div>
      </div>
    `;
  } else if (detail.subagents.length > 0) {
    topologyHtml = `
      <div class="section">
        <div class="section-head"><span>派生子代理 (${detail.subagents.length})</span></div>
        <div class="section-body board-grid">
          ${detail.subagents
            .map(
              (m) => `
              <div class="board-card">
                <div class="board-card-top"><strong>@${escapeHtml(m.name)}</strong></div>
                <div style="margin-top:4px;font-size:11.5px;color:var(--fg-2)">${escapeHtml(m.description || "子代理队友")}</div>
              </div>`,
            )
            .join("")}
        </div>
      </div>
    `;
  } else {
    topologyHtml = `
      <div class="section">
        <div class="section-head"><span>Agents 拓扑图</span></div>
        <div class="section-body" style="color:var(--fg-2)">当前为单兵执行或尚未产生子代理会话（选择「子代理」或「Teams 协作」后，所有派生节点与父子连线将在此实时呈现）。</div>
      </div>
    `;
  }

  const boardHtml =
    detail.teamTasks.length > 0
      ? `
        <div class="section">
          <div class="section-head"><span>Teams 共享任务板 (${safeNum(detail.teamCompletedCount)}/${safeNum(detail.teamTasksCount)})</span></div>
          <div class="section-body board-grid">
            ${detail.teamTasks
              .map((bt) => {
                const blockedHtml =
                  bt.blockedBy && bt.blockedBy.length > 0
                    ? `<div>依赖：${bt.blockedBy.map((b) => `<code>${escapeHtml(b)}</code>`).join(" ")}</div>`
                    : "";
                return `
                  <div class="board-card">
                    <div class="board-card-top">
                      <code>${escapeHtml(bt.id)}</code>
                      <span class="${statusPillClass(bt.status)}">${escapeHtml(statusLabel(bt.status))}</span>
                    </div>
                    <div class="board-card-subject">${escapeHtml(bt.subject)}</div>
                    <div class="board-card-meta">
                      <div>负责人：<strong>${escapeHtml(bt.owner || "未认领")}</strong></div>
                      ${blockedHtml}
                    </div>
                  </div>
                `;
              })
              .join("")}
          </div>
        </div>`
      : detail.mode === "teams"
        ? `<div class="section"><div class="section-head"><span>Teams 共享任务板</span></div><div class="section-body" style="color:var(--fg-2)">本次 Teams 任务未在共享任务板建单（任务量小时 DSH 会自动降级为单兵或直接派队友）。</div></div>`
        : "";

  return `${topologyHtml}${boardHtml}`;
}

function modeLabel(mode: WorkerMode): string {
  if (mode === "solo") return "单兵";
  if (mode === "subagent") return "子代理";
  return "Teams";
}

function effortLabel(effort: ReasoningEffort): string {
  const map: Record<ReasoningEffort, string> = {
    max: "最高",
    xhigh: "极高",
    high: "高",
    medium: "中",
    low: "低",
    off: "关闭",
  };
  return map[effort] ?? effort;
}

function permissionLabel(perm: PermissionMode): string {
  if (perm === "read-only") return "只读";
  if (perm === "workspace-write") return "可写工作区";
  return "完全权限";
}

function statusLabel(status: string): string {
  switch (status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
    case "timed_out":
      return "已超时";
    case "pending":
      return "待认领";
    case "in_progress":
      return "进行中";
    default:
      return status;
  }
}

function statusPillClass(status: string): string {
  if (status === "running" || status === "in_progress") return "pill pill-running";
  if (status === "completed") return "pill pill-completed";
  if (status === "cancelled" || status === "pending") return "pill pill-warn";
  return "pill pill-failed";
}

async function boot() {
  mountShell();
  updateTopbar();
  updateTaskList(true);
  updateDetailArea(true);

  try {
    await app.connect();
    state.connected = true;
    state.connectError = null;

    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    const caps = app.getHostCapabilities();
    state.canMessage = Boolean(caps?.message);
    state.canUpdateContext = Boolean(caps?.updateModelContext);

    await refreshAll(false);
  } catch (err) {
    state.connected = false;
    state.connectError = err instanceof Error ? err.message : String(err);
    updateTopbar();
    updateDetailArea(true);
  }
}

void boot();
