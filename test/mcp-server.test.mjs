import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpServer, MODELS_APP_URI, MONITOR_APP_URI, MCP_APP_MIME, TOOLS } from '../src/mcp-server.mjs';
import { SubagentManager } from '../src/subagent-manager.mjs';

const SERVER_PATH = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url));

function makeStubManager(home) {
  const web = {
    kind: 'web',
    async available() { return { ok: true, reachable: true, authenticated: true, url: 'http://127.0.0.1:3080', modelsCount: 1 }; },
    async listModels() { return [{ provider: 'opendesign', model: 'deepseek-v4.1-flash-eco', name: 'Flash', reasoningEfforts: ['low'], default: true }]; },
    async createSession() { return { sessionId: 's-1', webUrl: 'http://127.0.0.1:3080/?session=s-1' }; },
    sendPrompt(_sid, text, { onEvent }) {
      const done = new Promise((r) => setTimeout(() => {
        onEvent?.({ type: 'tool_call', id: '1', name: 'bash', status: 'started' });
        onEvent?.({ type: 'text', delta: `ok:${text.slice(-10)}` });
        r({ finalText: `ok:${text.slice(-10)}`, reason: 'completed' });
      }, 15));
      return Promise.resolve({ turnId: 't-1', done });
    },
    async getState() { return { state: 'idle' }; },
    async abort() {},
    async close() {},
  };
  return new SubagentManager({ home, backends: { web } });
}

test('createMcpServer handles initialize, tools/list, tools/call, and progress notifications', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-'));
  try {
    const notifications = [];
    const srv = createMcpServer({
      manager: makeStubManager(tmp),
      notify: (method, params) => notifications.push({ method, params }),
    });

    const init = await srv.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'dsh-subagent');
    assert.deepEqual(init.result.capabilities.resources, {});

    const list = await srv.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(list.result.tools.length, 17);
    assert.equal(TOOLS.length, 17);
    assert.ok(list.result.tools.some((t) => t.name === 'respond_interaction'));
    const cfgTool = list.result.tools.find((t) => t.name === 'configure_models');
    assert.equal(cfgTool._meta.ui.resourceUri, MODELS_APP_URI);
    assert.equal(cfgTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);
    const appSaveTool = list.result.tools.find((t) => t.name === 'app_save_model_config');
    assert.deepEqual(appSaveTool._meta.ui.visibility, ['app']);

    const resList = await srv.handleMessage({ jsonrpc: '2.0', id: 21, method: 'resources/list' });
    assert.equal(resList.result.resources.length, 2);
    assert.equal(resList.result.resources[0].uri, MODELS_APP_URI);
    assert.equal(resList.result.resources[0].mimeType, MCP_APP_MIME);

    const resRead = await srv.handleMessage({ jsonrpc: '2.0', id: 22, method: 'resources/read', params: { uri: MODELS_APP_URI } });
    assert.equal(resRead.result.contents[0].mimeType, MCP_APP_MIME);
    assert.match(resRead.result.contents[0].text, /DSH Subagent/);

    const cfgCall = await srv.handleMessage({
      jsonrpc: '2.0', id: 23, method: 'tools/call',
      params: { name: 'configure_models', arguments: {} },
    });
    assert.equal(cfgCall.result.structuredContent.config.defaultModel, 'opendesign/deepseek-v4.1-flash-eco');
    assert.equal(cfgCall.result.structuredContent.config.defaultTurnTimeoutSeconds, 0);
    assert.equal(cfgCall.result.structuredContent.models.length, 1);

    const cfgUpdate = await srv.handleMessage({
      jsonrpc: '2.0', id: 24, method: 'tools/call',
      params: { name: 'configure_models', arguments: { defaultTurnTimeoutSeconds: 3600 } },
    });
    assert.equal(cfgUpdate.result.structuredContent.config.defaultTurnTimeoutSeconds, 3600);

    const inv = await srv.handleMessage({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'invoke', arguments: { prompt: 'hello world', name: 'w1' } },
    });
    const invData = JSON.parse(inv.result.content[0].text);
    assert.equal(invData.name, 'w1');
    assert.equal(invData.state, 'running');

    const waitRes = await srv.handleMessage({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'wait_subagents', arguments: { agents: ['w1'] }, _meta: { progressToken: 'pt-1' } },
    });
    const waitData = JSON.parse(waitRes.result.content[0].text);
    assert.equal(waitData.done.length, 1);
    assert.equal(waitData.done[0].state, 'done');
    assert.ok(notifications.some((n) => n.method === 'notifications/progress' && n.params.progressToken === 'pt-1'));

    const errRes = await srv.handleMessage({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'unknown_tool', arguments: {} },
    });
    assert.equal(errRes.result.isError, true);

    const respRes = await srv.handleMessage({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'respond_interaction', arguments: { agent: 'w1', answer: 'ok' } },
    });
    assert.equal(respRes.result.isError, true);
    assert.match(respRes.result.content[0].text, /respondInteraction/);

    const mcpCfg = JSON.parse(await fs.readFile(new URL('../mcp_config.json', import.meta.url), 'utf8'));
    const cfgTools = mcpCfg.mcpServers['dsh-subagent'].tools;
    for (const t of TOOLS) {
      const appOnly = Array.isArray(t._meta?.ui?.visibility) && t._meta.ui.visibility.length === 1 && t._meta.ui.visibility[0] === 'app';
      if (!appOnly) {
        assert.ok(cfgTools[t.name], `mcp_config.json missing tool "${t.name}"`);
      }
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('stdio JSON-RPC lifecycle via child process (newline + Content-Length)', async () => {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, DSH_SUBAGENT_HOME: os.tmpdir() },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const lines = [];
  let buf = '';
  const waiters = [];
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const l = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (l) {
        const msg = JSON.parse(l);
        if (waiters.length) waiters.shift()(msg);
        else lines.push(msg);
      }
    }
  });
  const nextMsg = () => lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => waiters.push(r));

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  const r1 = await nextMsg();
  assert.equal(r1.id, 1);
  assert.equal(r1.result.serverInfo.name, 'dsh-subagent');

  // Content-Length framing
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_types', arguments: {} } });
  child.stdin.write(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
  const r2 = await nextMsg();
  assert.equal(r2.id, 2);
  const types = JSON.parse(r2.result.content[0].text);
  assert.ok(types.some((t) => t.name === 'coder'));

  child.stdin.end();
  await new Promise((r) => child.on('close', r));
});

test('--cli mode executes list_types cleanly', async () => {
  const out = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [SERVER_PATH, '--cli', 'list_types', '{}'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    p.stdout.on('data', (d) => chunks.push(d));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) reject(new Error(`exit ${code}`));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
  const types = JSON.parse(out);
  assert.ok(Array.isArray(types) && types.length >= 8);
});

test('agentPreset is exposed on define_type, invoke, and batch_invoke schemas', () => {
  const byName = new Map(TOOLS.map((t) => [t.name, t]));
  assert.ok(byName.get('define_type').inputSchema.properties.agentPreset);
  assert.ok(byName.get('invoke').inputSchema.properties.agentPreset);
  assert.ok(byName.get('batch_invoke').inputSchema.properties.agentPreset);
  assert.ok(byName.get('batch_invoke').inputSchema.properties.tasks.items.properties.agentPreset);
});

test('zcode and mcode backends and monitor_subagents are exposed across MCP schemas', async () => {
  const byName = new Map(TOOLS.map((t) => [t.name, t]));
  for (const backendName of ['zcode', 'mcode']) {
    assert.ok(byName.get('list_models').inputSchema.properties.backend.enum.includes(backendName));
    assert.ok(byName.get('configure_models').inputSchema.properties.backend.enum.includes(backendName));
    assert.ok(byName.get('app_save_model_config').inputSchema.properties.backend.enum.includes(backendName));
    assert.ok(byName.get('invoke').inputSchema.properties.backend.enum.includes(backendName));
    assert.ok(byName.get('batch_invoke').inputSchema.properties.tasks.items.properties.backend.enum.includes(backendName));
  }
  assert.deepEqual(byName.get('configure_models').inputSchema.properties.defaultBackend.enum, ['auto', 'mcode', 'zcode', 'web', 'headless']);
  assert.deepEqual(byName.get('app_save_model_config').inputSchema.properties.defaultBackend.enum, ['auto', 'mcode', 'zcode', 'web', 'headless']);
  assert.ok(byName.get('configure_models').inputSchema.properties.allowBackendFallback);
  assert.equal(byName.get('monitor_subagents')._meta.ui.resourceUri, MONITOR_APP_URI);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-mon-'));
  try {
    const srv = createMcpServer({ manager: makeStubManager(tmp) });
    const resList = await srv.handleMessage({ jsonrpc: '2.0', id: 10, method: 'resources/list' });
    assert.ok(resList.result.resources.some((r) => r.uri === MONITOR_APP_URI));
    const monRead = await srv.handleMessage({ jsonrpc: '2.0', id: 11, method: 'resources/read', params: { uri: MONITOR_APP_URI } });
    assert.equal(monRead.result.contents[0].mimeType, MCP_APP_MIME);
    assert.match(monRead.result.contents[0].text, /DSH Subagent/);
    const monCall = await srv.handleMessage({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'monitor_subagents', arguments: {} } });
    assert.equal(monCall.result.isError, undefined);
    assert.ok(Array.isArray(monCall.result.structuredContent.agents));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
