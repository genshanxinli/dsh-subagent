import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const entry = path.join(root, 'ui', 'src', 'models-app.js');
const outFile = path.join(root, 'ui', 'models-app.html');

const bundled = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  write: false,
});

const js = bundled.outputFiles[0].text.replaceAll('</script>', '<\\/script>');

const css = `
:root {
  color-scheme: light dark;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--color-background-primary, #ffffff);
  color: var(--color-text-primary, #1f2328);
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  font-size: 13px;
  line-height: 1.45;
}
.shell {
  max-width: 880px;
  margin: 0 auto;
  padding: 14px 16px 24px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.topbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
}
.title-block h1 {
  margin: 0 0 4px;
  font-size: 16px;
  font-weight: 600;
}
.subline {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  color: var(--color-text-secondary, #59636e);
  font-size: 12px;
}
.top-actions {
  display: flex;
  gap: 8px;
}
.card {
  background: var(--color-background-secondary, #f6f8fa);
  border: 1px solid var(--color-border-primary, #d0d7de);
  border-radius: 8px;
}
.toolbar {
  padding: 10px 12px;
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  justify-content: space-between;
}
.search {
  flex: 1 1 220px;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid var(--color-border-primary, #d0d7de);
  background: var(--color-background-primary, #ffffff);
  color: var(--color-text-primary, #1f2328);
  font: inherit;
}
.search:focus {
  outline: 2px solid var(--color-ring-primary, #0969da);
  outline-offset: 1px;
}
.toggle-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  user-select: none;
  font-size: 12px;
}
.groups {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.group {
  overflow: hidden;
}
.group-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 12px;
  border-bottom: 1px solid var(--color-border-primary, #d0d7de);
  background: var(--color-background-tertiary, rgba(127,127,127,0.06));
}
.group-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.group-actions {
  display: flex;
  gap: 6px;
}
.group-list {
  display: flex;
  flex-direction: column;
}
.model-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border-top: 1px solid var(--color-border-secondary, rgba(127,127,127,0.16));
  cursor: pointer;
}
.model-row:first-child { border-top: none; }
.model-row:hover {
  background: var(--color-background-tertiary, rgba(127,127,127,0.08));
}
.model-row.is-enabled {
  background: var(--color-background-primary, rgba(255,255,255,0.45));
}
.row-left {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
  flex: 1;
}
.model-check {
  margin-top: 3px;
  width: 15px;
  height: 15px;
  cursor: pointer;
}
.model-info {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.model-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-weight: 500;
}
.model-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--color-text-secondary, #59636e);
}
.model-desc {
  font-size: 11.5px;
  color: var(--color-text-secondary, #59636e);
}
.muted {
  color: var(--color-text-secondary, #59636e);
  font-size: 12px;
}
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--color-background-tertiary, rgba(127,127,127,0.12));
}
.badge, .pill {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
}
.badge.ok {
  background: var(--color-background-success, rgba(26, 127, 55, 0.14));
  color: var(--color-text-success, #1a7f37);
}
.badge.warn {
  background: var(--color-background-warning, rgba(154, 103, 0, 0.14));
  color: var(--color-text-warning, #9a6700);
}
.badge.err {
  background: var(--color-background-danger, rgba(207, 34, 46, 0.14));
  color: var(--color-text-danger, #cf222e);
}
.pill.default-pill {
  background: var(--color-background-info, rgba(9, 105, 218, 0.14));
  color: var(--color-text-info, #0969da);
}
.pill.web-pill {
  background: var(--color-background-tertiary, rgba(127,127,127,0.15));
  color: var(--color-text-secondary, #59636e);
}
.btn {
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid var(--color-border-primary, #d0d7de);
  background: var(--color-background-primary, #ffffff);
  color: var(--color-text-primary, #1f2328);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.btn:hover:not(:disabled) {
  border-color: var(--color-ring-primary, #0969da);
}
.btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.btn-xs { padding: 3px 8px; font-size: 11px; }
.timeout-bar {
  padding: 9px 12px;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.timeout-info {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  font-size: 12px;
}
.timeout-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.num-input {
  width: 78px;
  padding: 3px 6px;
  border-radius: 6px;
  border: 1px solid var(--color-border-primary, #d0d7de);
  background: var(--color-background-primary, #ffffff);
  color: var(--color-text-primary, #1f2328);
  font: inherit;
  font-size: 12px;
}
.btn-active {
  background: var(--color-background-info, rgba(9, 105, 218, 0.12));
  color: var(--color-text-info, #0969da);
  border-color: var(--color-border-info, #0969da);
}
.banner {
  padding: 8px 12px;
  border-radius: 6px;
  font-size: 12px;
  border: 1px solid var(--color-border-primary, #d0d7de);
}
.banner.success {
  background: var(--color-background-success, rgba(26, 127, 55, 0.12));
  color: var(--color-text-success, #1a7f37);
  border-color: var(--color-border-success, rgba(26, 127, 55, 0.35));
}
.banner.error {
  background: var(--color-background-danger, rgba(207, 34, 46, 0.12));
  color: var(--color-text-danger, #cf222e);
  border-color: var(--color-border-danger, rgba(207, 34, 46, 0.35));
}
.banner.warn {
  background: var(--color-background-warning, rgba(154, 103, 0, 0.12));
  color: var(--color-text-warning, #9a6700);
  border-color: var(--color-border-warning, rgba(154, 103, 0, 0.35));
}
.banner.info {
  background: var(--color-background-info, rgba(9, 105, 218, 0.1));
  color: var(--color-text-info, #0969da);
}
.empty {
  padding: 28px 16px;
  text-align: center;
  color: var(--color-text-secondary, #59636e);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.spinner {
  width: 18px;
  height: 18px;
  border: 2px solid var(--color-border-primary, #d0d7de);
  border-top-color: var(--color-ring-primary, #0969da);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
`.trim();

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>DSH Subagent 模型配置</title>
<style>${css}</style>
</head>
<body>
<div id="app"></div>
<script>${js}</script>
</body>
</html>
`;

await fs.writeFile(outFile, html, 'utf8');
const stat = await fs.stat(outFile);
process.stdout.write(`Built ${outFile} (${stat.size} bytes)\n`);

const monitorEntry = path.join(root, 'ui', 'src', 'monitor-app.js');
const monitorOutFile = path.join(root, 'ui', 'monitor-app.html');
const monitorBundled = await esbuild.build({
  entryPoints: [monitorEntry],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  write: false,
});
const monitorJs = monitorBundled.outputFiles[0].text.replaceAll('</script>', '<\\/script>');
const monitorHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>DSH Subagent 实时进度监控</title>
<style>${css}</style>
</head>
<body>
<div id="app"></div>
<script>${monitorJs}</script>
</body>
</html>
`;
await fs.writeFile(monitorOutFile, monitorHtml, 'utf8');
const monitorStat = await fs.stat(monitorOutFile);
process.stdout.write(`Built ${monitorOutFile} (${monitorStat.size} bytes)\n`);
