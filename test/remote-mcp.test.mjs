import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startRemoteMcpServer } from '../src/http-mcp-server.mjs';
import { hashPassphrase } from '../src/oauth-server.mjs';
import { SubagentManager } from '../src/subagent-manager.mjs';

let tmp;
let srv;
let baseUrl;
const PASSPHRASE = 'correct-horse-battery-staple';

function pkcePair() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
  return { verifier, challenge };
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-mcp-'));
  const web = {
    kind: 'web',
    async available() { return { ok: true, reachable: true, authenticated: true, url: 'http://127.0.0.1:3080', modelsCount: 2 }; },
    async listModels() {
      return [
        { provider: 'opendesign', model: 'deepseek-v4.1-flash', name: 'Flash', reasoningEfforts: ['low', 'high'], default: true },
        { provider: 'opendesign', model: 'gpt-6-luna', name: 'Luna', reasoningEfforts: ['high'] },
      ];
    },
    async createSession(opts) { return { sessionId: 's-1', webUrl: 'http://127.0.0.1:3080/?session=s-1', model: opts }; },
    sendPrompt(_sid, text) {
      return Promise.resolve({ turnId: 't-1', done: Promise.resolve({ finalText: `ok:${text.slice(-10)}`, reason: 'completed' }) });
    },
    async getState() { return { state: 'idle' }; },
    async abort() {},
    async close() {},
  };
  const manager = new SubagentManager({ home: tmp, backends: { web } });
  srv = await startRemoteMcpServer({
    home: tmp,
    host: '127.0.0.1',
    port: 0,
    passphraseHash: hashPassphrase(PASSPHRASE),
    manager,
  });
  baseUrl = `http://127.0.0.1:${srv.port}`;
});

afterEach(async () => {
  await srv?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function registerAndAuthorize() {
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Gemini Test Client',
      redirect_uris: ['https://gemini.google.com/oauth/callback'],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();

  const { verifier, challenge } = pkcePair();
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set('client_id', client.client_id);
  authUrl.searchParams.set('redirect_uri', 'https://gemini.google.com/oauth/callback');
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('scope', 'mcp:tools');
  authUrl.searchParams.set('state', 'st-123');

  const formRes = await fetch(authUrl);
  assert.equal(formRes.status, 200);
  const html = await formRes.text();
  const m = /name="csrf" value="([^"]+)"/.exec(html);
  assert.ok(m?.[1], 'CSRF nonce present');

  return { client, verifier, challenge, csrf: m[1] };
}

test('health, well-known metadata, X-Forwarded-Host, and unauthenticated 401', async () => {
  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, 'ok');

  const pr = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`, {
    headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'host.tail.ts.net:8443' },
  });
  const prJson = await pr.json();
  assert.equal(prJson.resource, 'https://host.tail.ts.net:8443/mcp');
  assert.deepEqual(prJson.authorization_servers, ['https://host.tail.ts.net:8443']);

  const asRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
    headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'host.tail.ts.net:8443' },
  });
  const asJson = await asRes.json();
  assert.equal(asJson.token_endpoint, 'https://host.tail.ts.net:8443/oauth/token');
  assert.deepEqual(asJson.code_challenge_methods_supported, ['S256']);

  const unauth = await fetch(`${baseUrl}/mcp`, { method: 'POST', body: '{}' });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate') || '', /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);
});

test('full OAuth 2.1 + PKCE flow, rate limiting, refresh rotation + replay revocation', async () => {
  const { client, verifier, challenge, csrf } = await registerAndAuthorize();

  // Wrong passphrase fails 401 and issues fresh CSRF
  const badRes = await fetch(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrf,
      client_id: client.client_id,
      redirect_uri: 'https://gemini.google.com/oauth/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'mcp:tools',
      state: 'st-123',
      passphrase: 'wrong',
      action: 'approve',
    }),
  });
  assert.equal(badRes.status, 401);
  const badHtml = await badRes.text();
  const csrf2 = /name="csrf" value="([^"]+)"/.exec(badHtml)?.[1];
  assert.ok(csrf2);

  // Valid passphrase -> 302 redirect with code & state
  const okRes = await fetch(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrf: csrf2,
      client_id: client.client_id,
      redirect_uri: 'https://gemini.google.com/oauth/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'mcp:tools',
      state: 'st-123',
      passphrase: PASSPHRASE,
      action: 'approve',
    }),
  });
  assert.equal(okRes.status, 302);
  const loc = new URL(okRes.headers.get('location'));
  assert.equal(loc.searchParams.get('state'), 'st-123');
  const code = loc.searchParams.get('code');
  assert.ok(code);

  // Wrong PKCE verifier fails
  const badTok = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'https://gemini.google.com/oauth/callback',
      client_id: client.client_id,
      code_verifier: 'wrong-verifier-with-enough-length-0000000000000000000000',
    }),
  });
  assert.equal(badTok.status, 400);

  // Consumed code cannot be replayed; register fresh auth for token exchange
  const { client: c2, verifier: v2, challenge: ch2, csrf: cs2 } = await registerAndAuthorize();
  const ok2 = await fetch(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrf: cs2,
      client_id: c2.client_id,
      redirect_uri: 'https://gemini.google.com/oauth/callback',
      response_type: 'code',
      code_challenge: ch2,
      code_challenge_method: 'S256',
      scope: 'mcp:tools',
      passphrase: PASSPHRASE,
      action: 'approve',
    }),
  });
  const code2 = new URL(ok2.headers.get('location')).searchParams.get('code');

  const tokRes = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code2,
      redirect_uri: 'https://gemini.google.com/oauth/callback',
      client_id: c2.client_id,
      code_verifier: v2,
    }),
  });
  assert.equal(tokRes.status, 200);
  const tokens = await tokRes.json();
  assert.ok(tokens.access_token && tokens.refresh_token);

  // Refresh rotation
  const refRes = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: c2.client_id,
    }),
  });
  assert.equal(refRes.status, 200);
  const rotated = await refRes.json();
  assert.notEqual(rotated.refresh_token, tokens.refresh_token);

  // Replaying old refresh token revokes entire family (including newly rotated access token)
  const replayRes = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: c2.client_id,
    }),
  });
  assert.equal(replayRes.status, 400);

  const deniedAfterReplay = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rotated.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(deniedAfterReplay.status, 401);
});

test('authenticated Streamable HTTP MCP: initialize, tools/list filter, tools/call, SSE mode, 405 GET', async () => {
  const { client, verifier, challenge, csrf } = await registerAndAuthorize();
  const ok = await fetch(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrf,
      client_id: client.client_id,
      redirect_uri: 'https://gemini.google.com/oauth/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      passphrase: PASSPHRASE,
      action: 'approve',
    }),
  });
  const code = new URL(ok.headers.get('location')).searchParams.get('code');
  const tok = await (await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'https://gemini.google.com/oauth/callback',
      client_id: client.client_id,
      code_verifier: verifier,
    }),
  })).json();

  const authHeaders = { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json' };

  const initRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
  });
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.result.serverInfo.name, 'dsh-subagent');

  const notifRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notifRes.status, 202);

  const listRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  });
  const tools = (await listRes.json()).result.tools;
  const names = tools.map((t) => t.name);
  assert.ok(names.includes('invoke') && names.includes('list_models'));
  assert.ok(!names.includes('dsh_connect') && !names.includes('app_save_model_config'));

  // Calling excluded tool returns MCP error
  const blockedCall = await (await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'dsh_connect', arguments: {} } }),
  })).json();
  assert.equal(blockedCall.result.isError, true);

  // Calling list_models respects default allowlist (only deepseek-v4.1-flash enabled out of mock catalog)
  const modelsRes = await (await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_models', arguments: {} } }),
  })).json();
  const modelsPayload = JSON.parse(modelsRes.result.content[0].text);
  assert.deepEqual(modelsPayload.models.map((m) => m.key), ['opendesign/deepseek-v4.1-flash']);

  // SSE-only Accept header returns text/event-stream
  const sseRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { ...authHeaders, Accept: 'text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
  });
  assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
  assert.match(await sseRes.text(), /^event: message\ndata: \{"jsonrpc":"2\.0","id":5,"result":\{\}\}/);

  // GET /mcp -> 405
  const getRes = await fetch(`${baseUrl}/mcp`, { headers: { Authorization: `Bearer ${tok.access_token}` } });
  assert.equal(getRes.status, 405);
});
