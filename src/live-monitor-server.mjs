import http from 'node:http';

const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>DSH Subagents Live Monitor</title>
<style>
  :root {
    --bg: #0d1117; --card: #161b22; --border: #30363d; --text: #e6edf3;
    --muted: #8b949e; --accent: #58a6ff; --green: #3fb950; --red: #f85149; --yellow: #d29922;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; font-size: 13px; }
  header { position: sticky; top: 0; z-index: 10; background: rgba(13,17,23,0.92); backdrop-filter: blur(8px); border-bottom: 1px solid var(--border); padding: 12px 18px; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 15px; display: flex; align-items: center; gap: 8px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--green); display: inline-block; }
  .dot.offline { background: var(--red); }
  .meta { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; color: var(--muted); font-size: 12px; }
  .pill { padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--card); font-size: 11px; color: var(--text); }
  .pill.running { border-color: var(--accent); color: var(--accent); }
  .pill.done { border-color: var(--green); color: var(--green); }
  .pill.error { border-color: var(--red); color: var(--red); }
  .pill.cancelled { border-color: var(--yellow); color: var(--yellow); }
  main { max-width: 1120px; margin: 0 auto; padding: 16px; display: grid; gap: 12px; }
  .empty { text-align: center; color: var(--muted); padding: 48px 16px; border: 1px dashed var(--border); border-radius: 10px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
  .card-head { padding: 10px 14px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
  .card-title { display: flex; align-items: center; gap: 8px; font-weight: 600; }
  .card-actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  button { background: #21262d; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
  button:hover { border-color: var(--accent); }
  button.danger { color: var(--red); }
  .card-body { padding: 12px 14px; display: grid; gap: 10px; }
  .active-tool { background: rgba(88,166,255,0.1); border: 1px solid rgba(88,166,255,0.35); border-radius: 6px; padding: 6px 10px; font-family: ui-monospace, monospace; font-size: 12px; color: var(--accent); }
  .tools { display: flex; flex-wrap: wrap; gap: 6px; }
  .tool-chip { font-family: ui-monospace, monospace; font-size: 11px; padding: 2px 7px; border-radius: 5px; background: #0d1117; border: 1px solid var(--border); color: var(--muted); }
  .tool-chip.started { border-color: var(--accent); color: var(--accent); }
  .tool-chip.done { border-color: rgba(63,185,80,0.4); color: var(--green); }
  .tool-chip.error { border-color: rgba(248,81,73,0.5); color: var(--red); }
  pre.stream { margin: 0; padding: 10px 12px; background: #0d1117; border: 1px solid var(--border); border-radius: 6px; max-height: 280px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.5; }
  .err { color: var(--red); background: rgba(248,81,73,0.1); border: 1px solid rgba(248,81,73,0.35); padding: 8px 10px; border-radius: 6px; }
  .steer-row { display: flex; gap: 6px; }
  .steer-row input { flex: 1; background: #0d1117; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 5px 10px; font-size: 12px; }
  code { font-family: ui-monospace, monospace; font-size: 11px; color: var(--muted); }
</style>
</head>
<body>
<header>
  <h1><span id="connDot" class="dot"></span>DSH Subagents Live Monitor</h1>
  <div class="meta" id="headerMeta">Connecting...</div>
</header>
<main id="root"><div class="empty">Waiting for live snapshot...</div></main>
<script>
const root = document.getElementById('root');
const headerMeta = document.getElementById('headerMeta');
const connDot = document.getElementById('connDot');

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));
}
function fmtMs(ms) {
  const s = Math.floor((ms || 0) / 1000);
  return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's';
}
async function postAction(body) {
  await fetch('/api/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
function copyText(t, btn) {
  navigator.clipboard?.writeText(t).then(() => {
    const old = btn.textContent; btn.textContent = 'Copied!'; setTimeout(() => btn.textContent = old, 1200);
  }).catch(() => {});
}
function render(snap) {
  headerMeta.innerHTML =
    '<span class="pill">Default: ' + esc(snap.defaultBackend || 'auto') + '</span>' +
    '<span class="pill">Fallback: ' + (snap.allowBackendFallback ? 'on' : 'strict') + '</span>' +
    '<span class="pill running">Active: ' + (snap.activeAgents || 0) + ' / ' + (snap.totalAgents || 0) + '</span>';

  const agents = snap.agents || [];
  if (!agents.length) {
    root.innerHTML = '<div class="empty">No subagents dispatched yet. Dispatch a subagent from Antigravity to watch live progress here.</div>';
    return;
  }
  root.innerHTML = agents.map(a => {
    const modelStr = a.model ? ((a.model.provider ? a.model.provider + '/' : '') + (a.model.model || '')) : 'default';
    const usageStr = a.usage ? (' · ' + (a.usage.totalTokens || ((a.usage.inputTokens||0)+(a.usage.outputTokens||0))) + ' tok') : '';
    const toolsHtml = (a.toolCalls || []).map(t =>
      '<span class="tool-chip ' + esc(t.status) + '">' + esc(t.name) + ' [' + esc(t.status) + ']</span>'
    ).join('');
    const activeHtml = a.activeTool ? '<div class="active-tool">Running tool: ' + esc(a.activeTool.name) + '</div>' : '';
    const errHtml = a.error ? '<div class="err">' + esc(a.error) + '</div>' : '';
    const resumeBtn = a.resumeCommand ? '<button onclick="copyText(' + JSON.stringify(a.resumeCommand) + ', this)">Copy mcode --session</button>' : '';
    const cancelBtn = a.state === 'running' ? '<button class="danger" onclick="postAction({action:\\'cancel\\',agentId:' + JSON.stringify(a.agentId) + '})">Cancel</button>' : '';
    const steerRow = a.state === 'running'
      ? '<div class="steer-row"><input id="steer_' + esc(a.agentId) + '" placeholder="Send follow-up / steer..." /><button onclick="(function(){const el=document.getElementById(\\'steer_' + esc(a.agentId) + '\\');if(el&&el.value.trim()){postAction({action:\\'steer\\',agentId:' + JSON.stringify(a.agentId) + ',message:el.value.trim()});el.value=\\'\\';}})()">Send</button></div>'
      : '';
    return '<section class="card">' +
      '<div class="card-head">' +
        '<div class="card-title"><span class="pill ' + esc(a.state) + '">' + esc(a.state) + '</span><span>' + esc(a.name) + '</span><span class="pill">' + esc(a.backend) + '</span><code>' + esc(modelStr) + esc(usageStr) + ' · ' + fmtMs(a.elapsedMs) + '</code></div>' +
        '<div class="card-actions">' + resumeBtn + cancelBtn + '</div>' +
      '</div>' +
      '<div class="card-body">' +
        activeHtml +
        (toolsHtml ? '<div class="tools">' + toolsHtml + '</div>' : '') +
        errHtml +
        '<pre class="stream">' + esc(a.liveText || '(waiting for output...)') + '</pre>' +
        steerRow +
      '</div>' +
    '</section>';
  }).join('');
}

const es = new EventSource('/events');
es.onopen = () => connDot.classList.remove('offline');
es.onerror = () => connDot.classList.add('offline');
es.addEventListener('snapshot', (e) => {
  try { render(JSON.parse(e.data)); } catch {}
});
</script>
</body>
</html>`;

export class LiveMonitorServer {
  constructor({
    manager,
    host = '127.0.0.1',
    port = Number(process.env.DSH_MONITOR_PORT || 0),
    throttleMs = 80,
  } = {}) {
    this._manager = manager;
    this._host = host;
    this._port = Number.isFinite(port) && port >= 0 ? port : 0;
    this._throttleMs = throttleMs;
    this._server = null;
    this._clients = new Set();
    this._unsub = null;
    this._url = null;
    this._pendingTimer = null;
  }

  get url() {
    return this._url;
  }

  async start() {
    if (this._server) return { url: this._url };

    const server = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url || '/', `http://${this._host}`);
        if (req.method === 'GET' && u.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(DASHBOARD_HTML);
          return;
        }
        if (req.method === 'GET' && u.pathname === '/api/snapshot') {
          const snap = await this._manager.getMonitorSnapshot();
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify(snap));
          return;
        }
        if (req.method === 'GET' && u.pathname === '/events') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          });
          res.write(': connected\n\n');
          this._clients.add(res);
          req.on('close', () => this._clients.delete(res));
          const snap = await this._manager.getMonitorSnapshot();
          res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
          return;
        }
        if (req.method === 'POST' && u.pathname === '/api/action') {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          let result = { ok: false };
          if (body.action === 'cancel' || body.action === 'kill') {
            result = await this._manager.manage({ action: body.action, agent: body.agentId });
          } else if (body.action === 'steer' && body.message) {
            result = await this._manager.sendMessage({
              agent: body.agentId,
              message: body.message,
              interrupt: true,
              wait: false,
            });
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(result));
          this._scheduleBroadcast();
          return;
        }
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not Found');
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      }
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this._port, this._host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    server.unref();
    this._server = server;
    this._url = `http://${this._host}:${addr.port}`;
    this._manager.setMonitorUrl?.(this._url);
    this._unsub = this._manager.subscribe?.(() => this._scheduleBroadcast()) || null;
    return { url: this._url };
  }

  _scheduleBroadcast() {
    if (this._clients.size === 0) return;
    if (this._pendingTimer) return;
    this._pendingTimer = setTimeout(async () => {
      this._pendingTimer = null;
      if (this._clients.size === 0) return;
      try {
        const snap = await this._manager.getMonitorSnapshot();
        const payload = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`;
        for (const res of [...this._clients]) {
          try {
            res.write(payload);
          } catch {
            this._clients.delete(res);
          }
        }
      } catch {
        /* ignore broadcast errors */
      }
    }, this._throttleMs);
  }

  async close() {
    if (this._pendingTimer) {
      clearTimeout(this._pendingTimer);
      this._pendingTimer = null;
    }
    if (this._unsub) {
      this._unsub();
      this._unsub = null;
    }
    for (const res of [...this._clients]) {
      try { res.end(); } catch {}
    }
    this._clients.clear();
    if (this._server) {
      const s = this._server;
      this._server = null;
      s.closeAllConnections?.();
      await new Promise((resolve) => s.close(() => resolve()));
    }
    this._url = null;
    this._manager.setMonitorUrl?.(null);
  }
}

export default LiveMonitorServer;
