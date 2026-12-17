import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import YAML, { type ScalarTag } from "yaml";
import type { ProviderModelOption, ProviderOption, ReasoningEffort } from "./types.js";

const EFFORT_ORDER: ReasoningEffort[] = ["max", "xhigh", "high", "medium", "low", "off"];

export const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";

interface AllowedMcpPolicy {
  raw: string;
  allowAll: boolean;
  names: Set<string>;
}

/**
 * 解析可选环境变量 DSH_ALLOWED_MCPS：
 * - 为空（默认）：不向 headless Worker 自动注入任何第三方 MCP
 * - "*"：继承 DSH Desktop 中全部已启用且非 OAuth 的 MCP（强制 toolLoading: on-demand）
 * - 逗号分隔列表（如 "github,filesystem"）：仅按需挂载指定名称的 MCP
 */
function parseAllowedMcpPolicy(): AllowedMcpPolicy {
  const raw = (process.env.DSH_ALLOWED_MCPS ?? "").trim();
  if (!raw) {
    return { raw: "", allowAll: false, names: new Set<string>() };
  }
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.includes("*")) {
    return { raw, allowAll: true, names: new Set<string>() };
  }
  return { raw, allowAll: false, names: new Set<string>(parts) };
}

export interface CordisJsExpr {
  __cordisJs: string;
}

/**
 * Cordis YAML 的 !!js 自定义标签双向处理器（YAML.parse 与 YAML.stringify 共用）。
 */
export const CORDIS_JS_TAG: ScalarTag = {
  tag: "tag:yaml.org,2002:js",
  identify: (value): value is CordisJsExpr =>
    Boolean(value && typeof value === "object" && "__cordisJs" in (value as Record<string, unknown>)),
  resolve: (str: string): CordisJsExpr => ({ __cordisJs: str }),
  stringify: (item) => String((item.value as CordisJsExpr).__cordisJs),
};

export interface DshLaunchCommand {
  command: string;
  prefixArgs: string[];
  envOverlay: Record<string, string>;
  useCmdShell: boolean;
  source: string;
}

export interface InheritedPluginPatch {
  disabled?: boolean;
  config?: Record<string, unknown>;
}

export interface DesktopInheritedConfig {
  /** 用于诊断展示的有效网关地址（优先 DSH_BASE_URL > desktop/web > headless/root > 默认官方地址） */
  deepseekBaseUrl: string;
  /** 仅当通过 DSH_BASE_URL 或 desktop/web 配置显式指定时有值；未指定时不覆写 headless 自身网关配置 */
  explicitDeepseekBaseUrl?: string;
  piAiProviders: Record<string, Record<string, unknown>>;
  inheritedMcpServers: Record<string, Record<string, unknown>>;
  headlessHasMcpManager: boolean;
  configWarning?: string;
  sessionLogPatch?: InheritedPluginPatch;
  webSearchPatch?: InheritedPluginPatch;
  webDeepseekApiPatch?: InheritedPluginPatch;
  webPatch?: InheritedPluginPatch;
  sourceFile?: string;
}

interface CachedDesktopConfig {
  fingerprint: string;
  data: DesktopInheritedConfig;
}

let desktopConfigCache: CachedDesktopConfig | null = null;

export function resolveDshLaunch(): DshLaunchCommand {
  const explicitBin = process.env.DSH_BIN?.trim();
  if (explicitBin) {
    return buildLaunchFromCandidate(explicitBin, `env:DSH_BIN (${explicitBin})`);
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    const defaultCmd = join(
      localAppData,
      "Programs",
      "DeepSeek Harness",
      "resources",
      "runtime",
      "cli",
      "bin",
      "dsh.cmd",
    );
    if (existsSync(defaultCmd)) {
      return buildLaunchFromCandidate(defaultCmd, `desktop-default (${defaultCmd})`);
    }
  }

  const pathEntries = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
  const candidates = process.platform === "win32" ? ["dsh.cmd", "dsh.exe", "dsh"] : ["dsh"];
  for (const dir of pathEntries) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (!trimmed) continue;
    for (const file of candidates) {
      const full = join(trimmed, file);
      if (existsSync(full)) {
        return buildLaunchFromCandidate(full, `PATH (${full})`);
      }
    }
  }

  const fallbackCmd = process.platform === "win32" ? "dsh.cmd" : "dsh";
  return {
    command: fallbackCmd,
    prefixArgs: [],
    envOverlay: {},
    useCmdShell: process.platform === "win32",
    source: "fallback:dsh",
  };
}

function buildLaunchFromCandidate(candidatePath: string, fallbackSource: string): DshLaunchCommand {
  const lower = candidatePath.toLowerCase();
  if (process.platform === "win32" && (lower.endsWith(".cmd") || lower.endsWith(".bat"))) {
    const parsed = tryParseDshCmdShim(candidatePath);
    if (parsed) return parsed;
    return {
      command: candidatePath,
      prefixArgs: [],
      envOverlay: {},
      useCmdShell: true,
      source: fallbackSource,
    };
  }
  return {
    command: candidatePath,
    prefixArgs: [],
    envOverlay: {},
    useCmdShell: false,
    source: fallbackSource,
  };
}

function tryParseDshCmdShim(cmdPath: string): DshLaunchCommand | null {
  if (!existsSync(cmdPath)) return null;
  let content: string;
  try {
    content = readFileSync(cmdPath, "utf8");
  } catch {
    return null;
  }

  const binDir = dirname(resolve(cmdPath));

  const desktopLine = content.match(
    /"(%~dp0[^"]+\.exe)"\s+(--expose-internals\s+)?"(%~dp0[^"]+\.m?js)"/i,
  );
  if (desktopLine) {
    const exePath = expandDp0(desktopLine[1], binDir);
    const jsPath = expandDp0(desktopLine[3], binDir);
    const asarMarker = jsPath.toLowerCase().indexOf(".asar");
    const asarArchive = asarMarker >= 0 ? jsPath.slice(0, asarMarker + 5) : null;
    const jsReachable = asarArchive ? existsSync(asarArchive) : existsSync(jsPath);
    if (existsSync(exePath) && jsReachable) {
      const prefixArgs: string[] = [];
      if (desktopLine[2]) prefixArgs.push("--expose-internals");
      prefixArgs.push(jsPath);
      const envOverlay: Record<string, string> = {};
      if (/ELECTRON_RUN_AS_NODE\s*=\s*1/i.test(content)) {
        envOverlay.ELECTRON_RUN_AS_NODE = "1";
      }
      return {
        command: exePath,
        prefixArgs,
        envOverlay,
        useCmdShell: false,
        source: `desktop-direct (${exePath})`,
      };
    }
  }

  const npmMatch = content.match(/"%(?:~dp0|dp0%)\\?([^"]+node_modules[^"]+\.m?js)"/i);
  if (npmMatch) {
    const jsPath = resolve(binDir, npmMatch[1]);
    if (existsSync(jsPath)) {
      return {
        command: process.execPath,
        prefixArgs: [jsPath],
        envOverlay: {},
        useCmdShell: false,
        source: `node-shim (${jsPath})`,
      };
    }
  }

  return null;
}

function expandDp0(raw: string, binDir: string): string {
  const rel = raw.replace(/^%~dp0[\\/]?/i, "");
  return resolve(binDir, rel);
}

export function buildCmdExeArgs(cmdPath: string, dshArgs: string[]): string[] {
  const quoteSafe = (arg: string): string => {
    if (/[\r\n"]/.test(arg)) {
      throw new Error(`Windows cmd.exe 回退参数包含非法字符（换行或引号）: ${arg}`);
    }
    const escaped = arg.replaceAll("%", "%%");
    return `"${escaped}"`;
  };
  const inner = [quoteSafe(cmdPath), ...dshArgs.map(quoteSafe)].join(" ");
  return ["/d", "/s", "/c", `"${inner}"`];
}

function fileFingerprint(path: string | undefined): string {
  if (!path) return "";
  try {
    const st = statSync(path);
    return `${path}:${st.mtimeMs}:${st.size}`;
  } catch {
    return `${path}:missing`;
  }
}

/**
 * 仅检测 patch 文件是否通过 Cordis `insert` 实际注入了目标插件实例。
 * 注意：dsh-base / dsh-headless 默认不含 mcp-manager，单独的顶层 `id: mcp-manager` 覆写会被忽略，
 * 因此必须区分 insert 注入与裸 id 覆写，避免误判导致 MCP 静默未挂载。
 */
function patchFileInsertsPluginId(filePath: string, targetId: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = YAML.parse(raw, { customTags: [CORDIS_JS_TAG] });
    if (!Array.isArray(parsed)) return false;
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      if (Array.isArray(rec.insert)) {
        for (const inserted of rec.insert) {
          if (
            inserted &&
            typeof inserted === "object" &&
            (inserted as Record<string, unknown>).id === targetId
          ) {
            return true;
          }
        }
      }
    }
  } catch {
    // 解析失败不阻断，后续交由主流程兜底
  }
  return false;
}

function parseCordisPatchArray(filePath: string): Array<Record<string, unknown>> | null {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf8");
  const parsed = YAML.parse(raw, { customTags: [CORDIS_JS_TAG] });
  if (!Array.isArray(parsed)) return null;
  return parsed.filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"));
}

/**
 * 读取本地 DSH 配置（带 mtimeMs + size 缓存），同时兼容 Desktop 与纯 CLI 用户：
 * - 依次合并 root / headless / desktop(或 web) 的 llm-pi-ai.providers 与 llm-deepseek.baseURL
 * - 仅当 DSH_BASE_URL 或 desktop/web 显式配置了 baseURL 时才记录 explicitDeepseekBaseUrl 供 patch 覆写，避免静默覆盖纯 CLI 用户配置
 * - 可选按 DSH_ALLOWED_MCPS 继承 desktop/web mcp-manager 中已启用且非 OAuth 的 MCP（强制 toolLoading: on-demand）
 * - 检测 headless/root patch 是否已存在 mcp-manager 避免 Cordis insert 双实例冲突
 * - 继承 desktop/web 的 session-log-deepseek 与 web 插件配置
 */
export function loadDesktopInheritedConfig(): DesktopInheritedConfig {
  const envBaseUrl = process.env.DSH_BASE_URL?.trim();
  const mcpPolicy = parseAllowedMcpPolicy();
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  const candidates = [
    join(dshHome, "profiles", "desktop", "cordis.patch.yml"),
    join(dshHome, "profiles", "web", "cordis.patch.yml"),
  ];
  const headlessPatchFile = join(dshHome, "profiles", "headless", "cordis.patch.yml");
  const rootPatchFile = join(dshHome, "cordis.patch.yml");

  const foundFile = candidates.find((p) => existsSync(p));
  const fingerprint = [
    fileFingerprint(foundFile),
    fileFingerprint(headlessPatchFile),
    fileFingerprint(rootPatchFile),
    `mcps:${mcpPolicy.raw}`,
  ].join("|");

  const applyEnvOverride = (base: DesktopInheritedConfig): DesktopInheritedConfig => {
    if (!envBaseUrl) return base;
    return {
      ...base,
      deepseekBaseUrl: envBaseUrl,
      explicitDeepseekBaseUrl: envBaseUrl,
    };
  };

  if (desktopConfigCache && desktopConfigCache.fingerprint === fingerprint) {
    return applyEnvOverride(desktopConfigCache.data);
  }

  const headlessHasMcpManager =
    patchFileInsertsPluginId(headlessPatchFile, "mcp-manager") ||
    patchFileInsertsPluginId(rootPatchFile, "mcp-manager");

  const data: DesktopInheritedConfig = {
    deepseekBaseUrl: DEFAULT_DEEPSEEK_BASE_URL,
    explicitDeepseekBaseUrl: undefined,
    piAiProviders: {},
    inheritedMcpServers: {},
    headlessHasMcpManager,
    sourceFile: foundFile,
  };
  const warnings: string[] = [];

  // 1) 先读取 root 与 headless 自身的 cordis.patch.yml（让纯 CLI 用户的自定义网关与 llm-pi-ai 供应商也能被识别与展示）
  for (const cliFile of [rootPatchFile, headlessPatchFile]) {
    if (!existsSync(cliFile)) continue;
    try {
      const entries = parseCordisPatchArray(cliFile);
      if (!entries) continue;
      for (const rec of entries) {
        const id = typeof rec.id === "string" ? rec.id : "";
        const cfg =
          rec.config && typeof rec.config === "object"
            ? (rec.config as Record<string, unknown>)
            : undefined;
        if (id === "llm-deepseek" && cfg && typeof cfg.baseURL === "string" && cfg.baseURL.trim()) {
          data.deepseekBaseUrl = cfg.baseURL.trim();
        } else if (id === "llm-pi-ai" && cfg?.providers && typeof cfg.providers === "object") {
          for (const [pName, pVal] of Object.entries(cfg.providers as Record<string, unknown>)) {
            if (pVal && typeof pVal === "object") {
              data.piAiProviders[pName] = pVal as Record<string, unknown>;
            }
          }
        }
      }
    } catch (err) {
      warnings.push(
        `解析配置 ${cliFile} 失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 2) 若存在 Desktop/Web 配置，按需继承其 baseURL、自定义供应商、非 OAuth MCP 与辅助插件设置
  if (foundFile) {
    try {
      const entries = parseCordisPatchArray(foundFile);
      const hasMcpPolicy = mcpPolicy.allowAll || mcpPolicy.names.size > 0;

      if (entries) {
        for (const rec of entries) {
          const id = typeof rec.id === "string" ? rec.id : "";
          const disabled = typeof rec.disabled === "boolean" ? rec.disabled : undefined;
          const cfg =
            rec.config && typeof rec.config === "object"
              ? (rec.config as Record<string, unknown>)
              : undefined;

          if (id === "llm-deepseek" && cfg && typeof cfg.baseURL === "string" && cfg.baseURL.trim()) {
            const url = cfg.baseURL.trim();
            data.deepseekBaseUrl = url;
            data.explicitDeepseekBaseUrl = url;
          } else if (id === "llm-pi-ai" && cfg?.providers && typeof cfg.providers === "object") {
            for (const [pName, pVal] of Object.entries(cfg.providers as Record<string, unknown>)) {
              if (pVal && typeof pVal === "object") {
                data.piAiProviders[pName] = pVal as Record<string, unknown>;
              }
            }
          } else if (
            hasMcpPolicy &&
            id === "mcp-manager" &&
            disabled !== true &&
            cfg?.servers &&
            typeof cfg.servers === "object"
          ) {
            for (const [serverName, serverVal] of Object.entries(
              cfg.servers as Record<string, unknown>,
            )) {
              if (
                (!mcpPolicy.allowAll && !mcpPolicy.names.has(serverName)) ||
                !serverVal ||
                typeof serverVal !== "object"
              ) {
                continue;
              }
              const srv = serverVal as Record<string, unknown>;
              if (srv.enabled === false) continue;
              // headless 无 mcp-account 服务，显式跳过启用状态的 OAuth MCP，防止启动阻塞或 401 报错
              const hasActiveOAuth =
                srv.oauth !== undefined &&
                srv.oauth !== null &&
                srv.oauth !== false &&
                !(
                  typeof srv.oauth === "object" &&
                  (srv.oauth as Record<string, unknown>).enabled === false
                );
              if (hasActiveOAuth) continue;
              const hasEndpoint =
                (typeof srv.url === "string" && srv.url.trim().length > 0) ||
                (typeof srv.command === "string" && srv.command.trim().length > 0);
              if (!hasEndpoint) continue;
              const sanitized: Record<string, unknown> = { ...srv };
              delete sanitized.oauth;
              sanitized.toolLoading = "on-demand";
              data.inheritedMcpServers[serverName] = sanitized;
            }
          } else if (id === "session-log-deepseek" && (disabled !== undefined || cfg)) {
            data.sessionLogPatch = { disabled, config: cfg };
          } else if (id === "web-search-deepseek" && (disabled !== undefined || cfg)) {
            data.webSearchPatch = { disabled, config: cfg };
          } else if (id === "web-deepseek-api" && (disabled !== undefined || cfg)) {
            data.webDeepseekApiPatch = { disabled, config: cfg };
          } else if (id === "web" && (disabled !== undefined || cfg)) {
            data.webPatch = { disabled, config: cfg };
          }
        }
      }
    } catch (err) {
      warnings.push(
        `解析桌面端配置 ${foundFile} 失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (warnings.length > 0) {
    data.configWarning = warnings.join("；");
  }

  desktopConfigCache = { fingerprint, data };
  return applyEnvOverride(data);
}

export function listAvailableProviders(): ProviderOption[] {
  const inherited = loadDesktopInheritedConfig();
  const options: ProviderOption[] = [
    {
      provider: "deepseek-official",
      models: [
        {
          id: "deepseek-flash",
          name: "DeepSeek Flash",
          supportedEfforts: ["max", "high", "low", "off"],
          hasExplicitEfforts: true,
        },
      ],
    },
  ];

  for (const [providerName, cfg] of Object.entries(inherited.piAiProviders)) {
    const modelsRaw = Array.isArray(cfg.models) ? cfg.models : [];
    const models: ProviderModelOption[] = [];

    for (const m of modelsRaw) {
      if (!m || typeof m !== "object") continue;
      const mRec = m as Record<string, unknown>;
      if (typeof mRec.id !== "string" || !mRec.id.trim()) continue;
      const id = mRec.id.trim();
      const name = typeof mRec.name === "string" && mRec.name.trim() ? mRec.name.trim() : id;

      let supportedEfforts: ReasoningEffort[] = ["off"];
      let hasExplicitEfforts = false;
      if (mRec.reasoningEfforts && typeof mRec.reasoningEfforts === "object") {
        const declared = Object.keys(mRec.reasoningEfforts as Record<string, unknown>).filter((k) =>
          (EFFORT_ORDER as string[]).includes(k),
        ) as ReasoningEffort[];
        if (declared.length > 0) {
          supportedEfforts = EFFORT_ORDER.filter((e) => declared.includes(e));
          hasExplicitEfforts = true;
        }
      }

      models.push({ id, name, supportedEfforts, hasExplicitEfforts });
    }

    if (models.length > 0) {
      options.push({ provider: providerName, models });
    }
  }

  return options;
}

export function findProviderModelOption(
  provider: string,
  modelId: string,
): ProviderModelOption | undefined {
  const p = listAvailableProviders().find((item) => item.provider === provider);
  return p?.models.find((m) => m.id === modelId);
}
