import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = resolve(rootDir, "dist");

await mkdir(distDir, { recursive: true });

// 1. 打包 MCP Server 为独立单文件 ESM，启动零 TS 转译开销
await build({
  entryPoints: [resolve(rootDir, "src/server.ts")],
  outfile: resolve(distDir, "server.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  banner: {
    // 兼容部分依赖在 ESM 中动态使用 createRequire
    js: 'import { createRequire as __dshCreateRequire } from "node:module"; const require = __dshCreateRequire(import.meta.url);',
  },
});

// 2. 打包零轮询后台唤醒等待脚本 dist/watch.mjs（供长任务配合 run_command 后台自动唤醒主会话）
await build({
  entryPoints: [resolve(rootDir, "src/watch.ts")],
  outfile: resolve(distDir, "watch.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
});

// 3. 打包 MCP App 前端脚本并内联进单一 HTML，严格满足默认 CSP (default-src 'none')
const uiResult = await build({
  entryPoints: [resolve(rootDir, "ui/app.ts")],
  bundle: true,
  write: false,
  platform: "browser",
  target: "es2022",
  format: "iife",
  charset: "utf8",
  minify: true,
});

const uiJs = uiResult.outputFiles[0].text;
const uiCss = await readFile(resolve(rootDir, "ui/styles.css"), "utf8");

// 大小写不敏感转义闭合标签，防止内联代码提前截断 <script>/<style>
const safeJs = uiJs.replace(/<\/script/gi, "<\\/script");
const safeCss = uiCss.replace(/<\/style/gi, "<\\/style");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DSH Workers Monitor</title>
  <style>${safeCss}</style>
</head>
<body>
  <div id="root"></div>
  <script>${safeJs}</script>
</body>
</html>
`;

await writeFile(resolve(distDir, "monitor.html"), html, "utf8");
console.log("[dsh-workers] build complete -> dist/server.mjs, dist/watch.mjs & dist/monitor.html");
