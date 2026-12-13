import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { SubagentManager } from '../src/subagent-manager.mjs';
import { LiveMonitorServer } from '../src/live-monitor-server.mjs';

function makeStreamingMockBackend() {
  let seq = 0;
  return {
    async available() { return { ok: true }; },
    async listModels() { return [{ provider: 'opendesign', model: 'deepseek-v4.1-flash-eco' }]; },
    async createSession() {
      const id = `mvs_live_${++seq}`;
      return { sessionId: id, resumeCommand: `mcode --session ${id}`, model: { provider: 'opendesign', model: 'deepseek-v4.1-flash-eco' } };
    },
    async sendPrompt(_sid, text, { onEvent } = {}) {
      const done = new Promise((resolve) => {
        setTimeout(() => {
          onEvent?.({ type: 'tool_call', callId: 'tc1', name: 'bash', status: 'started' });
          onEvent?.({ type: 'text', delta: 'Streaming chunk 1. ' });
        }, 15);
        setTimeout(() => {
          onEvent?.({ type: 'tool_call', callId: 'tc1', name: 'bash', status: 'done', output: 'ok' });
          onEvent?.({ type: 'text', delta: `Echo: ${text}` });
          onEvent?.({ type: 'turn_end', reason: 'completed', finalText: `Streaming chunk 1. Echo: ${text}` });
          resolve({ finalText: `Streaming chunk 1. Echo: ${text}`, reason: 'completed', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } });
        }, 40);
      });
      return { done };
    },
    async abort() { return { aborted: true }; },
    async close() { return { closed: true }; },
  };
}

test('LiveMonitorServer serves HTML dashboard, JSON snapshot, and real-time SSE stream', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'live-mon-'));
  const mgr = new SubagentManager({
    home: tmp,
    defaultBackend: 'mcode',
    allowBackendFallback: false,
    backends: { mcode: makeStreamingMockBackend() },
  });
  const server = new LiveMonitorServer({ manager: mgr, port: 0 });
  try {
    const { url } = await server.start();
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(mgr.getMonitorUrl(), url);

    // 1. HTML dashboard
    const htmlRes = await fetch(url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /EventSource\('\/events'\)/);

    // 2. Connect SSE client before invoking subagent
    const sseChunks = [];
    const sseReq = http.get(`${url}/events`);
    await new Promise((resolve, reject) => {
      sseReq.on('response', (res) => {
        assert.equal(res.statusCode, 200);
        res.setEncoding('utf8');
        res.on('data', (chunk) => sseChunks.push(chunk));
        resolve();
      });
      sseReq.on('error', reject);
    });

    // 3. Invoke subagent and wait for completion
    const res = await mgr.invoke({ prompt: 'watch me live', mode: 'sync' });
    assert.equal(res.state, 'done');
    assert.equal(res.monitorUrl, url);
    assert.match(res.resumeCommand, /^mcode --session mvs_live_/);

    await new Promise((r) => setTimeout(r, 80));
    sseReq.destroy();

    const joined = sseChunks.join('');
    assert.match(joined, /event: snapshot/);
    assert.match(joined, /Streaming chunk 1/);

    // 4. Snapshot API
    const snapRes = await fetch(`${url}/api/snapshot`);
    assert.equal(snapRes.status, 200);
    const snap = await snapRes.json();
    assert.equal(snap.agents.length, 1);
    assert.equal(snap.agents[0].backend, 'mcode');
    assert.match(snap.agents[0].liveText, /Streaming chunk 1/);
  } finally {
    await server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
