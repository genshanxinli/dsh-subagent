import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDefaultManager, createMcpServer } from '../src/mcp-server.mjs';
import { LiveMonitorServer } from '../src/live-monitor-server.mjs';

const RUN_LIVE = process.env.RUN_MCODE_E2E === '1';

async function withLiveEnv(fn) {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcode-e2e-'));
  const homeDir = path.join(tmpRoot, 'home');
  const gitRepo = path.join(tmpRoot, 'repo');
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(gitRepo, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: gitRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepo });
  await fs.writeFile(path.join(gitRepo, 'README.md'), 'hello mcode\n');
  execFileSync('git', ['add', '.'], { cwd: gitRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepo });

  const prevHome = process.env.DSH_SUBAGENT_HOME;
  const prevBackend = process.env.DSH_BACKEND;
  const prevFallback = process.env.DSH_ALLOW_FALLBACK;
  process.env.DSH_SUBAGENT_HOME = homeDir;
  process.env.DSH_BACKEND = 'mcode';
  process.env.DSH_ALLOW_FALLBACK = '0';

  const manager = createDefaultManager();
  const monitorServer = new LiveMonitorServer({ manager });
  const { url: monitorUrl } = await monitorServer.start();
  manager.setMonitorUrl(monitorUrl);
  const server = createMcpServer({ manager });
  try {
    return await fn({ manager, server, monitorServer, monitorUrl, gitRepo, homeDir });
  } finally {
    await monitorServer.close().catch(() => {});
    await manager.backends.mcode?.destroy?.().catch(() => {});
    if (prevHome === undefined) delete process.env.DSH_SUBAGENT_HOME;
    else process.env.DSH_SUBAGENT_HOME = prevHome;
    if (prevBackend === undefined) delete process.env.DSH_BACKEND;
    else process.env.DSH_BACKEND = prevBackend;
    if (prevFallback === undefined) delete process.env.DSH_ALLOW_FALLBACK;
    else process.env.DSH_ALLOW_FALLBACK = prevFallback;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

test('live MCode E2E: status, list_models, invoke, live monitor, set_model, send_message, kill', { skip: !RUN_LIVE }, async () => {
  await withLiveEnv(async ({ server, monitorUrl, gitRepo }) => {
    const status = await server.callTool('dsh_status', {});
    assert.equal(status.mcode.ok, true);
    assert.equal(status.defaultBackend, 'mcode');
    assert.equal(status.allowBackendFallback, false);
    assert.equal(status.monitorUrl, monitorUrl);

    const modelsAll = await server.callTool('list_models', { includeDisabled: true });
    assert.equal(modelsAll.backend, 'mcode');
    assert.ok(modelsAll.models.length >= 2);
    assert.ok(modelsAll.models.some((m) => m.provider === 'opendesign'));

    const inv = await server.callTool('invoke', {
      prompt: 'Reply with exactly the string: MCODE_E2E_OK_1. Do not run any tools.',
      type: 'fast',
      mode: 'sync',
      cwd: gitRepo,
      timeoutSeconds: 90,
    });
    assert.equal(inv.backend, 'mcode');
    assert.equal(inv.state, 'done');
    assert.match(inv.finalText, /MCODE_E2E_OK_1/);
    assert.equal(inv.monitorUrl, monitorUrl);
    assert.match(inv.resumeCommand || '', /^mcode --session /);

    // LiveMonitorServer HTTP snapshot & monitor_subagents MCP tool
    const snapRes = await fetch(`${monitorUrl}/api/snapshot`);
    assert.equal(snapRes.status, 200);
    const snap = await snapRes.json();
    assert.ok(snap.agents.some((a) => a.agentId === inv.agentId && a.backend === 'mcode'));

    const monTool = await server.callTool('monitor_subagents', {});
    assert.equal(monTool.structuredContent.monitorUrl, monitorUrl);
    assert.ok(monTool.structuredContent.agents.some((a) => a.agentId === inv.agentId));

    const setM = await server.callTool('manage_subagents', {
      action: 'set_model',
      agent: inv.agentId,
      provider: 'opendesign',
      model: 'deepseek-v4.1-flash-eco',
    });
    assert.equal(setM.model.model, 'deepseek-v4.1-flash-eco');

    const turn2 = await server.callTool('send_message', {
      agent: inv.agentId,
      message: 'Reply with exactly the string: MCODE_E2E_OK_2. Do not run any tools.',
      wait: true,
      timeoutSeconds: 90,
    });
    assert.equal(turn2.state, 'done');
    assert.match(turn2.finalText, /MCODE_E2E_OK_2/);

    const killed = await server.callTool('manage_subagents', { action: 'kill', agent: inv.agentId });
    assert.equal(killed.killed, true);
  });
});

test('live MCode E2E: batch_invoke parallel fan-out', { skip: !RUN_LIVE }, async () => {
  await withLiveEnv(async ({ server, gitRepo }) => {
    const batch = await server.callTool('batch_invoke', {
      mode: 'sync',
      timeoutSeconds: 120,
      tasks: [
        { prompt: 'Reply with exactly: MCODE_BATCH_A. Do not run any tools.', type: 'fast', cwd: gitRepo },
        { prompt: 'Reply with exactly: MCODE_BATCH_B. Do not run any tools.', type: 'fast', cwd: gitRepo },
      ],
    });
    assert.equal(batch.done.length, 2);
    for (const r of batch.done) {
      assert.equal(r.backend, 'mcode');
      assert.equal(r.state, 'done');
    }
  });
});
