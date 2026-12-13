import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const DEFAULT_MODELS = [
  'opendesign/deepseek-v4.1-flash',
  'opendesign/deepseek-v4.1-flash-eco',
];
const DEFAULT_MODEL = 'opendesign/deepseek-v4.1-flash';

const state = {
  payload: null,
  search: '',
  saving: false,
  loading: true,
  banner: null, // { kind: 'info'|'success'|'error', text }
};

const rootEl = document.getElementById('app');

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function setBanner(kind, text) {
  state.banner = text ? { kind, text } : null;
}

function extractPayload(result) {
  if (!result) return null;
  if (result.structuredContent) return result.structuredContent;
  const txt = result.content?.[0]?.text;
  if (typeof txt === 'string') {
    try {
      const parsed = JSON.parse(txt);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.models)) {
        return parsed;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

function applyPayload(result) {
  const payload = extractPayload(result);
  if (payload) {
    state.payload = payload;
    state.loading = false;
  }
  if (result?.isError) {
    const errText = result.content?.[0]?.text || '操作失败';
    setBanner('error', errText);
  }
  render();
}

function groupByProvider(models) {
  const map = new Map();
  for (const m of models) {
    const p = m.provider || 'unknown';
    if (!map.has(p)) map.set(p, []);
    map.get(p).push(m);
  }
  return [...map.entries()];
}

function render() {
  if (!rootEl) return;
  const payload = state.payload;
  if (!payload) {
    rootEl.innerHTML = `
      <div class="shell">
        <div class="card empty">
          <div class="spinner"></div>
          <div>正在加载 dsh-subagent 模型目录...</div>
        </div>
      </div>
    `;
    return;
  }

  const cfg = payload.config || {
    enabledModels: DEFAULT_MODELS,
    defaultModel: DEFAULT_MODEL,
    allowAllModels: false,
  };
  const enabledSet = new Set(cfg.enabledModels || []);
  const allowAll = Boolean(cfg.allowAllModels);
  const query = state.search.trim().toLowerCase();
  const allModels = Array.isArray(payload.models) ? payload.models : [];
  const filtered = query
    ? allModels.filter((m) =>
        `${m.key} ${m.name || ''} ${m.provider || ''} ${m.description || ''}`
          .toLowerCase()
          .includes(query),
      )
    : allModels;

  const groups = groupByProvider(filtered);
  const webOk = payload.status?.web?.ok;
  const headlessOk = payload.status?.headless?.ok;
  const zcodeOk = payload.status?.zcode?.ok;
  const mcodeOk = payload.status?.mcode?.ok;
  const zcodeVer = payload.status?.zcode?.version ? ` v${payload.status.zcode.version}` : '';
  const mcodeVer = payload.status?.mcode?.version ? ` v${payload.status.mcode.version}` : '';
  const backendBadge = payload.backend === 'mcode'
    ? `<span class="badge ok">MCode 已连接${esc(mcodeVer)}</span>`
    : payload.backend === 'zcode'
      ? `<span class="badge ok">ZCode 已连接${esc(zcodeVer)}</span>`
      : payload.backend === 'web'
        ? `<span class="badge ok">dsh web 已连接</span>`
        : payload.status?.defaultBackend === 'mcode' && mcodeOk
          ? `<span class="badge ok">MCode 已连接${esc(mcodeVer)}</span>`
          : payload.status?.defaultBackend === 'zcode' && zcodeOk
            ? `<span class="badge ok">ZCode 已连接${esc(zcodeVer)}</span>`
            : headlessOk
              ? `<span class="badge warn">${webOk === false && payload.status?.web?.reachable ? 'dsh web 未认证 · 当前使用 headless' : '当前使用 headless'}</span>`
              : `<span class="badge err">后端不可用</span>`;

  const enabledCount = allowAll ? allModels.length : enabledSet.size;
  const turnTimeoutSec = cfg.defaultTurnTimeoutSeconds ?? 0;
  const timeoutLabel = turnTimeoutSec > 0 ? `${turnTimeoutSec} 秒` : '不限时';
  const defaultBackend = cfg.defaultBackend || payload.status?.defaultBackend || 'auto';
  const allowFallback = cfg.allowBackendFallback !== undefined ? Boolean(cfg.allowBackendFallback) : true;
  const backendLabels = {
    mcode: 'MCode',
    zcode: 'ZCode',
    auto: '自动 (Web → Headless → MCode → ZCode)',
    web: 'DSH Web',
    headless: 'DSH Headless',
  };
  const backendLabel = backendLabels[defaultBackend] || defaultBackend;
  const mcodeTag = mcodeOk ? '在线' : '不可用';
  const zcodeTag = zcodeOk ? '在线' : '不可用';
  const webTag = webOk ? '已连接' : (payload.status?.web?.reachable ? '未认证' : '未启动');
  const hlTag = headlessOk ? '可用' : '不可用';

  const bannerHtml = state.banner
    ? `<div class="banner ${esc(state.banner.kind)}">${esc(state.banner.text)}</div>`
    : '';

  const catalogWarn = payload.catalogError
    ? `<div class="banner warn">实时目录拉取异常，已回退显示本地已配置项：${esc(payload.catalogError)}</div>`
    : '';

  const groupsHtml = groups.length === 0
    ? `<div class="card empty">没有匹配 “${esc(state.search)}” 的模型</div>`
    : groups.map(([provider, items]) => {
        const rows = items.map((m) => {
          const key = m.key || `${m.provider}/${m.model}`;
          const checked = allowAll || enabledSet.has(key);
          const isDefault = cfg.defaultModel === key;
          const efforts = (m.reasoningEfforts || []).filter((e) => e && e !== 'off');
          return `
            <label class="model-row ${checked ? 'is-enabled' : ''}" data-key="${esc(key)}">
              <div class="row-left">
                <input
                  type="checkbox"
                  class="model-check"
                  data-key="${esc(key)}"
                  ${checked ? 'checked' : ''}
                  ${allowAll || state.saving ? 'disabled' : ''}
                />
                <div class="model-info">
                  <div class="model-title">
                    <span class="model-name">${esc(m.name && m.name !== m.model ? `${m.name} (${m.model})` : m.model)}</span>
                    ${isDefault ? '<span class="pill default-pill">默认</span>' : ''}
                    ${m.default ? '<span class="pill web-pill">dsh web 默认</span>' : ''}
                  </div>
                  <div class="model-meta">
                    <code>${esc(key)}</code>
                    ${efforts.length ? `<span class="efforts">推理: ${esc(efforts.join(' / '))}</span>` : ''}
                  </div>
                  ${m.description ? `<div class="model-desc">${esc(m.description)}</div>` : ''}
                </div>
              </div>
              <div class="row-actions">
                <button
                  type="button"
                  class="btn btn-xs ${isDefault ? 'btn-active' : 'btn-ghost'}"
                  data-action="set-default"
                  data-key="${esc(key)}"
                  ${isDefault || state.saving ? 'disabled' : ''}
                >${isDefault ? '当前默认' : '设为默认'}</button>
              </div>
            </label>
          `;
        }).join('');

        return `
          <section class="card group">
            <div class="group-header">
              <div class="group-title">
                <strong>${esc(provider)}</strong>
                <span class="muted">${items.length} 个模型</span>
              </div>
              <div class="group-actions">
                <button type="button" class="btn btn-xs btn-ghost" data-action="provider-all" data-provider="${esc(provider)}" ${allowAll || state.saving ? 'disabled' : ''}>全选</button>
                <button type="button" class="btn btn-xs btn-ghost" data-action="provider-none" data-provider="${esc(provider)}" ${allowAll || state.saving ? 'disabled' : ''}>取消全选</button>
              </div>
            </div>
            <div class="group-list">${rows}</div>
          </section>
        `;
      }).join('');

  rootEl.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="title-block">
          <h1>DSH Subagent 模型配置</h1>
          <div class="subline">
            ${backendBadge}
            <span class="summary">已启用 <strong>${enabledCount}</strong> / ${allModels.length} · 默认：<code>${esc(cfg.defaultModel || '无')}</code></span>
          </div>
        </div>
        <div class="top-actions">
          <button type="button" class="btn btn-ghost" data-action="refresh" ${state.saving ? 'disabled' : ''}>刷新目录</button>
          <button type="button" class="btn btn-ghost" data-action="reset" ${state.saving ? 'disabled' : ''}>恢复默认两项</button>
        </div>
      </header>

      ${bannerHtml}
      ${catalogWarn}

      <section class="card toolbar">
        <input
          id="searchInput"
          type="search"
          class="search"
          placeholder="搜索 provider 或模型名..."
          value="${esc(state.search)}"
        />
        <label class="toggle-wrap" title="关闭时只允许并展示下方勾选的模型；开启后允许 dsh 全部模型">
          <input id="allowAllToggle" type="checkbox" ${allowAll ? 'checked' : ''} ${state.saving ? 'disabled' : ''} />
          <span>允许全部模型（不限制白名单）</span>
        </label>
      </section>

      <section class="card timeout-bar">
        <div class="timeout-info">
          <strong>默认后端：</strong>
          <span>${esc(backendLabel)}</span>
          <span class="muted">（${allowFallback ? '不可用时自动切备用' : '严格模式：不可用直接报错，不静默回退'}）</span>
        </div>
        <div class="timeout-controls">
          <button type="button" class="btn btn-xs ${defaultBackend === 'mcode' ? 'btn-active' : 'btn-ghost'}" data-action="set-backend" data-backend="mcode" ${state.saving ? 'disabled' : ''}>MCode (${esc(mcodeTag)})</button>
          <button type="button" class="btn btn-xs ${defaultBackend === 'zcode' ? 'btn-active' : 'btn-ghost'}" data-action="set-backend" data-backend="zcode" ${state.saving ? 'disabled' : ''}>ZCode (${esc(zcodeTag)})</button>
          <button type="button" class="btn btn-xs ${defaultBackend === 'auto' ? 'btn-active' : 'btn-ghost'}" data-action="set-backend" data-backend="auto" ${state.saving ? 'disabled' : ''}>自动 (auto)</button>
          <button type="button" class="btn btn-xs ${defaultBackend === 'web' ? 'btn-active' : 'btn-ghost'}" data-action="set-backend" data-backend="web" ${state.saving ? 'disabled' : ''}>DSH Web (${esc(webTag)})</button>
          <button type="button" class="btn btn-xs ${defaultBackend === 'headless' ? 'btn-active' : 'btn-ghost'}" data-action="set-backend" data-backend="headless" ${state.saving ? 'disabled' : ''}>DSH Headless (${esc(hlTag)})</button>
          <label class="toggle-wrap" title="关闭后仅使用默认后端，失败直接报错（推荐测试期关闭）">
            <input id="allowFallbackToggle" type="checkbox" ${allowFallback ? 'checked' : ''} ${state.saving ? 'disabled' : ''} />
            <span>允许自动回退</span>
          </label>
        </div>
      </section>

      <section class="card timeout-bar">
        <div class="timeout-info">
          <strong>单轮执行超时：</strong>
          <span>${esc(timeoutLabel)}</span>
          <span class="muted">（0 = 不限时；wait_subagents 超时不会中止子智能体）</span>
        </div>
        <div class="timeout-controls">
          <button type="button" class="btn btn-xs ${turnTimeoutSec === 0 ? 'btn-active' : 'btn-ghost'}" data-action="set-timeout" data-sec="0" ${state.saving ? 'disabled' : ''}>不限时</button>
          <button type="button" class="btn btn-xs ${turnTimeoutSec === 1800 ? 'btn-active' : 'btn-ghost'}" data-action="set-timeout" data-sec="1800" ${state.saving ? 'disabled' : ''}>30 分钟</button>
          <button type="button" class="btn btn-xs ${turnTimeoutSec === 3600 ? 'btn-active' : 'btn-ghost'}" data-action="set-timeout" data-sec="3600" ${state.saving ? 'disabled' : ''}>1 小时</button>
          <input id="timeoutInput" type="number" min="0" step="60" class="num-input" value="${esc(turnTimeoutSec)}" ${state.saving ? 'disabled' : ''} />
          <button type="button" class="btn btn-xs btn-ghost" data-action="apply-timeout" ${state.saving ? 'disabled' : ''}>应用(秒)</button>
        </div>
      </section>

      <main class="groups">${groupsHtml}</main>
    </div>
  `;
}

async function saveConfig(patchArgs, successText) {
  if (state.saving) return;
  state.saving = true;
  setBanner('info', '正在保存配置...');
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_save_model_config',
      arguments: patchArgs,
    });
    const payload = extractPayload(res);
    if (res?.isError) {
      setBanner('error', res.content?.[0]?.text || '保存失败');
    } else {
      if (payload) state.payload = payload;
      setBanner('success', successText || '配置已保存并立即生效');
    }
  } catch (err) {
    setBanner('error', `保存失败：${err?.message || String(err)}`);
  } finally {
    state.saving = false;
    render();
  }
}

async function refreshCatalog() {
  if (state.saving) return;
  state.saving = true;
  setBanner('info', '正在刷新模型目录...');
  render();
  try {
    const res = await app.callServerTool({
      name: 'configure_models',
      arguments: {},
    });
    const payload = extractPayload(res);
    if (payload) state.payload = payload;
    setBanner('success', '目录已更新');
  } catch (err) {
    setBanner('error', `刷新失败：${err?.message || String(err)}`);
  } finally {
    state.saving = false;
    render();
  }
}

rootEl?.addEventListener('input', (ev) => {
  const target = ev.target;
  if (target instanceof HTMLInputElement && target.id === 'searchInput') {
    state.search = target.value;
    const pos = target.selectionStart;
    render();
    const nextInput = document.getElementById('searchInput');
    if (nextInput instanceof HTMLInputElement) {
      nextInput.focus();
      if (pos !== null) nextInput.setSelectionRange(pos, pos);
    }
  }
});

rootEl?.addEventListener('change', async (ev) => {
  const target = ev.target;
  const payload = state.payload;
  if (!payload || !(target instanceof HTMLInputElement)) return;
  const cfg = payload.config;

  if (target.id === 'allowAllToggle') {
    await saveConfig(
      {
        enabledModels: cfg.enabledModels,
        defaultModel: cfg.defaultModel,
        allowAllModels: target.checked,
      },
      target.checked ? '已开启“允许全部模型”' : '已切换为白名单模式',
    );
    return;
  }

  if (target.id === 'allowFallbackToggle') {
    await saveConfig(
      {
        enabledModels: cfg.enabledModels,
        defaultModel: cfg.defaultModel,
        allowAllModels: cfg.allowAllModels,
        defaultTurnTimeoutSeconds: cfg.defaultTurnTimeoutSeconds ?? 0,
        defaultBackend: cfg.defaultBackend,
        allowBackendFallback: target.checked,
      },
      target.checked ? '已开启默认后端不可用时自动回退' : '已开启严格模式：默认后端不可用直接报错，不静默回退',
    );
    return;
  }

  if (target.classList.contains('model-check')) {
    const key = target.dataset.key;
    if (!key) return;
    const nextSet = new Set(cfg.enabledModels || []);
    if (target.checked) {
      nextSet.add(key);
    } else {
      if (nextSet.size <= 1) {
        target.checked = true;
        setBanner('error', '至少需要保留 1 个已启用模型');
        render();
        return;
      }
      nextSet.delete(key);
    }
    const enabledModels = [...nextSet];
    const defaultModel = enabledModels.includes(cfg.defaultModel) ? cfg.defaultModel : enabledModels[0];
    await saveConfig(
      { enabledModels, defaultModel, allowAllModels: false },
      `已${target.checked ? '启用' : '停用'} ${key}`,
    );
  }
});

rootEl?.addEventListener('click', async (ev) => {
  const btn = ev.target instanceof Element ? ev.target.closest('button') : null;
  if (!btn || !state.payload) return;
  const action = btn.dataset.action;
  const cfg = state.payload.config;
  const allModels = state.payload.models || [];

  if (action === 'refresh') {
    await refreshCatalog();
  } else if (action === 'reset') {
    await saveConfig(
      { reset: true },
      '已恢复默认：仅启用 opendesign/deepseek-v4.1-flash 与 opendesign/deepseek-v4.1-flash-eco',
    );
  } else if (action === 'set-default') {
    const key = btn.dataset.key;
    if (!key) return;
    const nextSet = new Set(cfg.enabledModels || []);
    if (!cfg.allowAllModels) nextSet.add(key);
    await saveConfig(
      { enabledModels: [...nextSet], defaultModel: key, allowAllModels: cfg.allowAllModels },
      `已将默认模型设为 ${key}`,
    );
  } else if (action === 'provider-all') {
    const provider = btn.dataset.provider;
    const nextSet = new Set(cfg.enabledModels || []);
    for (const m of allModels) {
      if (m.provider === provider) nextSet.add(m.key || `${m.provider}/${m.model}`);
    }
    await saveConfig(
      { enabledModels: [...nextSet], defaultModel: cfg.defaultModel, allowAllModels: false },
      `已全选 ${provider} 模型`,
    );
  } else if (action === 'set-backend') {
    const nextBackend = btn.dataset.backend;
    if (!nextBackend) return;
    await saveConfig(
      {
        enabledModels: cfg.enabledModels,
        defaultModel: cfg.defaultModel,
        allowAllModels: cfg.allowAllModels,
        defaultTurnTimeoutSeconds: cfg.defaultTurnTimeoutSeconds ?? 0,
        defaultBackend: nextBackend,
      },
      `默认后端已切换为 ${nextBackend}（不可用时将自动回退备用后端）`,
    );
  } else if (action === 'set-timeout') {
    const sec = Number(btn.dataset.sec || 0);
    await saveConfig(
      {
        enabledModels: cfg.enabledModels,
        defaultModel: cfg.defaultModel,
        allowAllModels: cfg.allowAllModels,
        defaultTurnTimeoutSeconds: sec,
      },
      sec > 0 ? `单轮执行超时已设为 ${sec} 秒` : '单轮执行超时已设为不限时',
    );
  } else if (action === 'apply-timeout') {
    const inp = document.getElementById('timeoutInput');
    const sec = inp instanceof HTMLInputElement ? Number(inp.value) : 0;
    if (!Number.isFinite(sec) || sec < 0) {
      setBanner('error', '超时秒数必须为大于等于 0 的数字（0 表示不限时）');
      render();
      return;
    }
    await saveConfig(
      {
        enabledModels: cfg.enabledModels,
        defaultModel: cfg.defaultModel,
        allowAllModels: cfg.allowAllModels,
        defaultTurnTimeoutSeconds: sec,
      },
      sec > 0 ? `单轮执行超时已设为 ${sec} 秒` : '单轮执行超时已设为不限时',
    );
  } else if (action === 'provider-none') {
    const provider = btn.dataset.provider;
    const nextList = (cfg.enabledModels || []).filter((k) => !k.startsWith(`${provider}/`));
    if (nextList.length === 0) {
      setBanner('error', '至少需要保留 1 个已启用模型');
      render();
      return;
    }
    const defaultModel = nextList.includes(cfg.defaultModel) ? cfg.defaultModel : nextList[0];
    await saveConfig(
      { enabledModels: nextList, defaultModel, allowAllModels: false },
      `已取消 ${provider} 的所有模型`,
    );
  }
});

const app = new App({ name: 'DSH Models', version: '0.1.0' }, {});

app.ontoolinput = () => {
  if (!state.payload) {
    state.loading = true;
    render();
  }
};

app.ontoolresult = (result) => {
  applyPayload(result);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

render();

(async () => {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (!state.payload) {
      await refreshCatalog();
    }
  } catch (err) {
    setBanner('error', `无法连接宿主：${err?.message || String(err)}`);
    render();
  }
})();
