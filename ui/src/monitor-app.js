import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const state = {
  snap: null,
  autoRefresh: true,
  busy: false,
  banner: null,
};

const rootEl = document.getElementById('app');

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function fmtMs(ms) {
  const s = Math.floor((ms || 0) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function extractSnapshot(result) {
  if (!result) return null;
  if (result.structuredContent) return result.structuredContent;
  const txt = result.content?.[0]?.text;
  if (typeof txt === 'string') {
    try {
      const parsed = JSON.parse(txt);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.agents)) return parsed;
    } catch { /* ignore */ }
  }
  return null;
}

function render() {
  if (!rootEl) return;
  const snap = state.snap;
  if (!snap) {
    rootEl.innerHTML = `<div class="shell"><div class="card empty"><div class="spinner"></div><div>正在加载子代理实时进度...</div></div></div>`;
    return;
  }

  const agents = Array.isArray(snap.agents) ? snap.agents : [];
  const monitorUrlHtml = snap.monitorUrl
    ? `<span class="muted">浏览器实时页：<code>${esc(snap.monitorUrl)}</code></span>`
    : '';
  const bannerHtml = state.banner
    ? `<div class="banner ${esc(state.banner.kind)}">${esc(state.banner.text)}</div>`
    : '';

  const cardsHtml = agents.length === 0
    ? `<div class="card empty">暂无子代理会话。派发子代理后此处将实时更新进度。</div>`
    : agents.map((a) => {
        const modelStr = a.model ? `${a.model.provider ? `${a.model.provider}/` : ''}${a.model.model || ''}` : 'default';
        const tok = a.usage ? (a.usage.totalTokens || ((a.usage.inputTokens || 0) + (a.usage.outputTokens || 0))) : 0;
        const badgeCls = a.state === 'running' ? 'badge warn' : a.state === 'done' ? 'badge ok' : 'badge err';
        const toolsHtml = (a.toolCalls || []).map((t) => `<span class="pill">${esc(t.name)} · ${esc(t.status)}</span>`).join(' ');
        const activeHtml = a.activeTool
          ? `<div class="banner info">正在执行工具：<code>${esc(a.activeTool.name)}</code></div>`
          : '';
        const errHtml = a.error ? `<div class="banner error">${esc(a.error)}</div>` : '';
        return `
          <section class="card group">
            <div class="group-header">
              <div class="group-title">
                <span class="${badgeCls}">${esc(a.state)}</span>
                <strong>${esc(a.name)}</strong>
                <span class="pill">${esc(a.backend)}</span>
                <code>${esc(modelStr)}</code>
                <span class="muted">${fmtMs(a.elapsedMs)}${tok ? ` · ${tok} tok` : ''}</span>
              </div>
              <div class="group-actions">
                ${a.resumeCommand ? `<button type="button" class="btn btn-xs btn-ghost" data-action="copy" data-text="${esc(a.resumeCommand)}">复制 mcode 接管命令</button>` : ''}
                ${a.state === 'running' ? `<button type="button" class="btn btn-xs btn-ghost" data-action="cancel" data-agent="${esc(a.agentId)}" ${state.busy ? 'disabled' : ''}>取消</button>` : ''}
              </div>
            </div>
            <div class="group-list" style="padding:10px 12px;gap:8px;">
              ${activeHtml}
              ${toolsHtml ? `<div style="display:flex;flex-wrap:wrap;gap:6px;">${toolsHtml}</div>` : ''}
              ${errHtml}
              <pre style="margin:0;padding:10px;border-radius:6px;background:var(--color-background-primary,#0d1117);border:1px solid var(--color-border-primary,#30363d);max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,monospace;font-size:12px;">${esc(a.liveText || '（等待输出...）')}</pre>
            </div>
          </section>
        `;
      }).join('');

  rootEl.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="title-block">
          <h1>DSH Subagent 实时进度监控</h1>
          <div class="subline">
            <span class="badge ok">默认后端：${esc(snap.defaultBackend || 'auto')}</span>
            <span class="summary">运行中 <strong>${snap.activeAgents || 0}</strong> / 共 ${snap.totalAgents || 0}</span>
            ${monitorUrlHtml}
          </div>
        </div>
        <div class="top-actions">
          <label class="toggle-wrap">
            <input id="autoRefreshToggle" type="checkbox" ${state.autoRefresh ? 'checked' : ''} />
            <span>自动刷新 (1.2s)</span>
          </label>
          <button type="button" class="btn btn-ghost" data-action="refresh" ${state.busy ? 'disabled' : ''}>立即刷新</button>
        </div>
      </header>
      ${bannerHtml}
      <div class="groups">${cardsHtml}</div>
    </div>
  `;
}

const app = new App({ name: 'DSH Monitor', version: '0.1.0' }, {});

async function fetchSnapshot() {
  try {
    const res = await app.callServerTool({ name: 'app_get_monitor_snapshot', arguments: {} });
    const snap = extractSnapshot(res);
    if (snap) {
      state.snap = snap;
      render();
    }
  } catch (err) {
    state.banner = { kind: 'error', text: `刷新失败：${err?.message || String(err)}` };
    render();
  }
}

document.addEventListener('change', (ev) => {
  const t = ev.target;
  if (t instanceof HTMLInputElement && t.id === 'autoRefreshToggle') {
    state.autoRefresh = t.checked;
  }
});

document.addEventListener('click', async (ev) => {
  const btn = ev.target instanceof Element ? ev.target.closest('button[data-action]') : null;
  if (!btn) return;
  const action = btn.dataset.action;
  if (action === 'refresh') {
    await fetchSnapshot();
  } else if (action === 'copy') {
    const txt = btn.dataset.text || '';
    navigator.clipboard?.writeText(txt).then(() => {
      state.banner = { kind: 'success', text: `已复制：${txt}` };
      render();
    }).catch(() => {});
  } else if (action === 'cancel') {
    const agent = btn.dataset.agent;
    if (!agent) return;
    state.busy = true;
    render();
    try {
      await app.callServerTool({ name: 'manage_subagents', arguments: { action: 'cancel', agent } });
      await fetchSnapshot();
    } finally {
      state.busy = false;
      render();
    }
  }
});

app.ontoolresult = (result) => {
  const snap = extractSnapshot(result);
  if (snap) {
    state.snap = snap;
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

render();

setInterval(() => {
  if (state.autoRefresh && !state.busy) {
    fetchSnapshot();
  }
}, 1200);

(async () => {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (!state.snap) await fetchSnapshot();
  } catch (err) {
    state.banner = { kind: 'error', text: `无法连接宿主：${err?.message || String(err)}` };
    render();
  }
})();
