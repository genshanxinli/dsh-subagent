// Zero-dependency OAuth 2.1 (PKCE S256) + RFC 7591 + RFC 8414 + RFC 9728 + RFC 7009 server.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CSRF_TTL_MS = 10 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = 5;
const MAX_BODY_BYTES = 64 * 1024;

const ALLOWED_AUTH_METHODS = new Set(['none', 'client_secret_post', 'client_secret_basic']);
const ALLOWED_GRANT_TYPES = new Set(['authorization_code', 'refresh_token']);

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyPkceS256(verifier, challenge) {
  if (!verifier || !challenge || verifier.length < 43 || verifier.length > 128) return false;
  const computed = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
  return timingSafeEqualStr(computed, challenge);
}

export function hashPassphrase(passphrase) {
  if (!passphrase || typeof passphrase !== 'string') throw new Error('passphrase is required');
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passphrase, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassphrase(passphrase, stored) {
  if (!passphrase || typeof passphrase !== 'string' || !stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  if (!salt || !hex) return false;
  const derived = crypto.scryptSync(passphrase, salt, 64).toString('hex');
  return timingSafeEqualStr(derived, hex);
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await fs.rename(tmp, filePath);
}

export class OAuthStore {
  constructor({ filePath, now = () => Date.now() } = {}) {
    this.filePath = filePath;
    this.now = now;
    this._data = { clients: {}, codes: {}, tokens: {} };
    this._initPromise = null;
  }

  async init() {
    if (!this._initPromise) {
      this._initPromise = (async () => {
        if (!this.filePath) return;
        try {
          const raw = await fs.readFile(this.filePath, 'utf8');
          const parsed = JSON.parse(raw);
          this._data = {
            clients: parsed?.clients && typeof parsed.clients === 'object' ? parsed.clients : {},
            codes: parsed?.codes && typeof parsed.codes === 'object' ? parsed.codes : {},
            tokens: parsed?.tokens && typeof parsed.tokens === 'object' ? parsed.tokens : {},
          };
        } catch {
          /* start empty */
        }
      })();
    }
    return this._initPromise;
  }

  _prune(ts = this.now()) {
    for (const [k, c] of Object.entries(this._data.codes)) {
      if (c.expiresAt <= ts || c.usedAt) delete this._data.codes[k];
    }
    for (const [k, t] of Object.entries(this._data.tokens)) {
      if (t.refreshExpiresAt <= ts || (t.revokedAt && ts - t.revokedAt > 24 * 60 * 60 * 1000)) {
        delete this._data.tokens[k];
      }
    }
  }

  async _persist() {
    this._prune();
    if (this.filePath) await writeJsonAtomic(this.filePath, this._data);
  }

  async registerClient(record) {
    await this.init();
    this._data.clients[record.clientId] = record;
    await this._persist();
    return record;
  }

  async getClient(clientId) {
    await this.init();
    return this._data.clients[clientId] || null;
  }

  async createCode(entry) {
    await this.init();
    this._data.codes[entry.codeHash] = entry;
    await this._persist();
  }

  async consumeCode(codeHash) {
    await this.init();
    const rec = this._data.codes[codeHash];
    const ts = this.now();
    if (!rec || rec.usedAt || rec.expiresAt <= ts) return null;
    rec.usedAt = ts;
    await this._persist();
    return rec;
  }

  async issueTokens({ clientId, scope = 'mcp:tools', resource = null, familyId = randomToken(16) }) {
    await this.init();
    const ts = this.now();
    const accessToken = randomToken(32);
    const refreshToken = randomToken(32);
    const id = randomToken(16);
    const rec = {
      id,
      familyId,
      clientId,
      scope,
      resource,
      accessTokenHash: sha256Hex(accessToken),
      refreshTokenHash: sha256Hex(refreshToken),
      accessExpiresAt: ts + ACCESS_TOKEN_TTL_MS,
      refreshExpiresAt: ts + REFRESH_TOKEN_TTL_MS,
      createdAt: ts,
      revokedAt: null,
    };
    this._data.tokens[id] = rec;
    await this._persist();
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope,
      record: rec,
    };
  }

  async getValidAccessToken(accessHash) {
    await this.init();
    const ts = this.now();
    for (const rec of Object.values(this._data.tokens)) {
      if (rec.accessTokenHash === accessHash) {
        if (rec.revokedAt || rec.accessExpiresAt <= ts) return null;
        return rec;
      }
    }
    return null;
  }

  async rotateRefreshToken(refreshHash) {
    await this.init();
    const ts = this.now();
    let target = null;
    for (const rec of Object.values(this._data.tokens)) {
      if (rec.refreshTokenHash === refreshHash) {
        target = rec;
        break;
      }
    }
    if (!target) return { ok: false, reason: 'invalid' };
    if (target.revokedAt) {
      // Replay of a rotated/revoked refresh token: revoke entire family
      for (const rec of Object.values(this._data.tokens)) {
        if (rec.familyId === target.familyId && !rec.revokedAt) rec.revokedAt = ts;
      }
      await this._persist();
      return { ok: false, reason: 'reused' };
    }
    if (target.refreshExpiresAt <= ts) {
      target.revokedAt = ts;
      await this._persist();
      return { ok: false, reason: 'expired' };
    }
    target.revokedAt = ts;
    const issued = await this.issueTokens({
      clientId: target.clientId,
      scope: target.scope,
      resource: target.resource,
      familyId: target.familyId,
    });
    return { ok: true, ...issued, previous: target };
  }

  async revokeToken(rawToken) {
    await this.init();
    const hash = sha256Hex(rawToken);
    const ts = this.now();
    let changed = false;
    for (const rec of Object.values(this._data.tokens)) {
      if ((rec.accessTokenHash === hash || rec.refreshTokenHash === hash) && !rec.revokedAt) {
        rec.revokedAt = ts;
        changed = true;
      }
    }
    if (changed) await this._persist();
    return changed;
  }

  async stats() {
    await this.init();
    const ts = this.now();
    const clients = Object.keys(this._data.clients).length;
    const activeTokens = Object.values(this._data.tokens).filter(
      (t) => !t.revokedAt && t.refreshExpiresAt > ts,
    ).length;
    return { clients, activeTokens };
  }
}

function getHeaderSingle(req, name) {
  const raw = req.headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw.split(',')[0]?.trim() || undefined;
  if (Array.isArray(raw) && raw.length > 0) return raw[0]?.split(',')[0]?.trim() || undefined;
  return undefined;
}

function isValidHostHeader(value) {
  return Boolean(value) && value.length <= 255 && !/[\s/@\\]/.test(value);
}

export function resolvePublicBaseUrl(req, { publicBaseUrl, host = '127.0.0.1', port = 8797 } = {}) {
  if (publicBaseUrl && publicBaseUrl.trim()) {
    return publicBaseUrl.trim().replace(/\/+$/, '');
  }
  const protoRaw = getHeaderSingle(req, 'x-forwarded-proto')?.toLowerCase();
  const proto = protoRaw === 'https' || protoRaw === 'http' ? protoRaw : undefined;
  const fwdHost = getHeaderSingle(req, 'x-forwarded-host');
  if (fwdHost && isValidHostHeader(fwdHost)) {
    return `${proto ?? 'https'}://${fwdHost}`.replace(/\/+$/, '');
  }
  const hostHeader = getHeaderSingle(req, 'host');
  if (hostHeader && isValidHostHeader(hostHeader)) {
    return `${proto ?? 'http'}://${hostHeader}`.replace(/\/+$/, '');
  }
  return `http://${host}:${port}`;
}

export function sendJson(res, status, body, extraHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendHtml(res, status, html) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(html);
}

function sendOAuthError(res, status, error, description, extraHeaders = {}) {
  sendJson(res, status, { error, error_description: description }, extraHeaders);
}

export async function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        req.destroy();
        reject(Object.assign(new Error('Request payload too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function parseFormOrJson(req) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    return { ok: false, status: err?.statusCode || 400, error: err?.message || 'Failed to read body' };
  }
  const ct = (req.headers['content-type'] || '').toLowerCase();
  if (ct.includes('application/json')) {
    if (!raw.trim()) return { ok: true, data: {} };
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, status: 400, error: 'JSON body must be an object' };
      }
      const data = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') data[k] = String(v);
      }
      return { ok: true, data };
    } catch {
      return { ok: false, status: 400, error: 'Invalid JSON body' };
    }
  }
  const params = new URLSearchParams(raw);
  const data = {};
  for (const [k, v] of params.entries()) data[k] = v;
  return { ok: true, data };
}

function isAllowedRedirectUri(rawUri) {
  let u;
  try { u = new URL(rawUri); } catch { return false; }
  if (u.hash) return false;
  if (u.protocol === 'https:') return Boolean(u.hostname);
  if (u.protocol === 'http:') {
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  }
  return false;
}

function parseBasicAuth(req) {
  const h = req.headers.authorization;
  if (typeof h !== 'string' || !/^Basic\s+/i.test(h)) return { present: false };
  const encoded = h.replace(/^Basic\s+/i, '').trim();
  if (!encoded) return { present: true, valid: false };
  let decoded;
  try { decoded = Buffer.from(encoded, 'base64').toString('utf8'); } catch { return { present: true, valid: false }; }
  const sep = decoded.indexOf(':');
  if (sep <= 0) return { present: true, valid: false };
  const rawId = decoded.slice(0, sep);
  const rawSecret = decoded.slice(sep + 1);
  try {
    return { present: true, valid: true, clientId: decodeURIComponent(rawId), clientSecret: decodeURIComponent(rawSecret) };
  } catch {
    return { present: true, valid: true, clientId: rawId, clientSecret: rawSecret };
  }
}

async function authenticateClient(req, body, store) {
  const basic = parseBasicAuth(req);
  if (basic.present && !basic.valid) {
    return { ok: false, status: 401, error: 'invalid_client', description: 'Malformed HTTP Basic header' };
  }
  if (basic.present && basic.valid && body.client_id && body.client_id !== basic.clientId) {
    return { ok: false, status: 400, error: 'invalid_request', description: 'Conflicting client_id' };
  }
  const clientId = basic.present && basic.valid ? basic.clientId : body.client_id;
  if (!clientId) return { ok: false, status: 401, error: 'invalid_client', description: 'Missing client_id' };

  const client = await store.getClient(clientId);
  if (!client) return { ok: false, status: 401, error: 'invalid_client', description: 'Unknown client_id' };

  if (client.tokenEndpointAuthMethod === 'none') {
    if (client.clientSecretHash) {
      return { ok: false, status: 401, error: 'invalid_client', description: 'Auth method mismatch' };
    }
    return { ok: true, client };
  }

  const presentedSecret = client.tokenEndpointAuthMethod === 'client_secret_basic'
    ? ((basic.present && basic.valid ? basic.clientSecret : undefined) ?? body.client_secret)
    : (body.client_secret ?? (basic.present && basic.valid ? basic.clientSecret : undefined));

  if (!presentedSecret || !client.clientSecretHash || !timingSafeEqualStr(sha256Hex(presentedSecret), client.clientSecretHash)) {
    return { ok: false, status: 401, error: 'invalid_client', description: 'Invalid client_secret' };
  }
  return { ok: true, client };
}

function redirectWithOAuthError(res, redirectUri, error, description, state) {
  const target = new URL(redirectUri);
  target.searchParams.set('error', error);
  target.searchParams.set('error_description', description);
  if (state) target.searchParams.set('state', state);
  res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
  res.end();
}

function renderSimpleError(title, message) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px;display:flex;min-height:100vh;align-items:center;justify-content:center;box-sizing:border-box}.card{max-width:460px;width:100%;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:28px}h1{margin:0 0 12px;font-size:20px;color:#f87171}p{margin:0;line-height:1.5;color:#cbd5e1;font-size:14px}</style>
</head><body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></div></body></html>`;
}

function renderConsentPage({ client, params, csrfNonce, errorMessage }) {
  const clientLabel = client.clientName || client.clientId;
  const scopeLabel = params.scope || 'mcp:tools';
  const errHtml = errorMessage ? `<div class="error" role="alert">${escapeHtml(errorMessage)}</div>` : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize DSH Subagent MCP</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px;display:flex;min-height:100vh;align-items:center;justify-content:center;box-sizing:border-box}
    .card{max-width:460px;width:100%;background:#1e293b;border:1px solid #334155;border-radius:14px;padding:28px;box-shadow:0 20px 45px rgba(0,0,0,.4)}
    h1{margin:0 0 8px;font-size:20px;color:#f8fafc}
    .sub{margin:0 0 18px;font-size:14px;color:#94a3b8;line-height:1.5}
    .meta{background:#0f172a;border:1px solid #334155;border-radius:8px;padding:12px 14px;margin-bottom:18px;font-size:13px}
    .meta div{margin:4px 0;word-break:break-all}
    .error{background:#450a0a;border:1px solid #dc2626;color:#fecaca;border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:13px}
    label{display:block;font-size:13px;font-weight:600;margin-bottom:6px;color:#cbd5e1}
    input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#f8fafc;font-size:15px;margin-bottom:16px}
    input[type=password]:focus{outline:2px solid #38bdf8;border-color:#38bdf8}
    .actions{display:flex;gap:10px}
    button{flex:1;padding:10px 14px;border-radius:8px;border:0;font-size:14px;font-weight:600;cursor:pointer}
    .approve{background:#0284c7;color:#fff}.approve:hover{background:#0369a1}
    .deny{background:#334155;color:#e2e8f0}.deny:hover{background:#475569}
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize DSH Subagent MCP</h1>
    <p class="sub"><strong>${escapeHtml(clientLabel)}</strong> is requesting remote access to your DeepSeek Harness subagent runner.</p>
    <div class="meta">
      <div><strong>Client ID:</strong> ${escapeHtml(client.clientId)}</div>
      <div><strong>Redirect URI:</strong> ${escapeHtml(params.redirectUri)}</div>
      <div><strong>Scope:</strong> ${escapeHtml(scopeLabel)}</div>
    </div>
    ${errHtml}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="csrf" value="${escapeHtml(csrfNonce)}" />
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="response_type" value="${escapeHtml(params.responseType)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="resource" value="${escapeHtml(params.resource)}" />
      <label for="passphrase">Server Passphrase</label>
      <input id="passphrase" type="password" name="passphrase" autocomplete="current-password" autofocus />
      <div class="actions">
        <button class="deny" type="submit" name="action" value="deny">Deny</button>
        <button class="approve" type="submit" name="action" value="approve">Authorize</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}

export async function authenticateBearer(req, res, store, baseUrl) {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const wwwAuthenticate = `Bearer realm="dsh-subagent", resource_metadata="${normalizedBase}/.well-known/oauth-protected-resource"`;
  const fail = () => {
    if (res && !res.headersSent) {
      res.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'WWW-Authenticate': wwwAuthenticate,
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ error: 'unauthorized', error_description: 'Valid Bearer access token required' }));
    }
    return { ok: false, status: 401, wwwAuthenticate };
  };
  const h = req.headers.authorization;
  if (typeof h !== 'string') return fail();
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  if (!m?.[1]) return fail();
  const token = await store.getValidAccessToken(sha256Hex(m[1]));
  if (!token) return fail();
  return { ok: true, token, rawToken: m[1] };
}

export function createOAuthHandler({ store, getPassphraseHash, publicBaseUrl, host = '127.0.0.1', port = 8797 }) {
  const csrfStore = new Map();
  const rateLimits = new Map();

  const prune = (now) => {
    for (const [k, v] of csrfStore.entries()) if (v.expiresAt <= now) csrfStore.delete(k);
    for (const [k, v] of rateLimits.entries()) if (now - v.windowStart >= RATE_LIMIT_WINDOW_MS) rateLimits.delete(k);
  };

  const issueCsrf = (clientId, redirectUri) => {
    const now = Date.now();
    prune(now);
    const nonce = randomToken(24);
    csrfStore.set(nonce, { clientId, redirectUri, expiresAt: now + CSRF_TTL_MS });
    return nonce;
  };

  const consumeCsrf = (nonce, clientId, redirectUri) => {
    const now = Date.now();
    const entry = csrfStore.get(nonce);
    csrfStore.delete(nonce);
    return Boolean(entry && entry.expiresAt > now && entry.clientId === clientId && entry.redirectUri === redirectUri);
  };

  const rateKeyFor = (clientId, req) => `${clientId}:${req.socket?.remoteAddress || 'unknown'}`;
  const isRateLimited = (key, now = Date.now()) => {
    const e = rateLimits.get(key);
    if (!e) return false;
    if (now - e.windowStart >= RATE_LIMIT_WINDOW_MS) { rateLimits.delete(key); return false; }
    return e.failures >= RATE_LIMIT_MAX_ATTEMPTS;
  };
  const recordFailure = (key, now = Date.now()) => {
    const e = rateLimits.get(key);
    if (!e || now - e.windowStart >= RATE_LIMIT_WINDOW_MS) {
      rateLimits.set(key, { failures: 1, windowStart: now });
      return 1;
    }
    e.failures += 1;
    return e.failures;
  };

  return async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const baseUrl = resolvePublicBaseUrl(req, { publicBaseUrl, host, port });

    if (
      method === 'GET' &&
      (pathname === '/.well-known/oauth-protected-resource' ||
        pathname === '/.well-known/oauth-protected-resource/mcp')
    ) {
      sendJson(res, 200, {
        resource: `${baseUrl}/mcp`,
        authorization_servers: [baseUrl],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp:tools'],
        resource_name: 'dsh-subagent',
      });
      return true;
    }

    if (
      method === 'GET' &&
      (pathname === '/.well-known/oauth-authorization-server' ||
        pathname === '/.well-known/openid-configuration')
    ) {
      sendJson(res, 200, {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/oauth/authorize`,
        token_endpoint: `${baseUrl}/oauth/token`,
        registration_endpoint: `${baseUrl}/oauth/register`,
        revocation_endpoint: `${baseUrl}/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        code_challenge_methods_supported: ['S256'],
        scopes_supported: ['mcp:tools'],
      });
      return true;
    }

    if (pathname === '/oauth/register') {
      if (method !== 'POST') {
        sendOAuthError(res, 405, 'invalid_request', 'Method not allowed', { Allow: 'POST' });
        return true;
      }
      let rawBody;
      try {
        rawBody = await readBody(req);
      } catch (err) {
        sendOAuthError(res, err?.statusCode || 400, 'invalid_request', err?.message || 'Bad request');
        return true;
      }
      let parsed;
      try {
        parsed = JSON.parse(rawBody || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object expected');
      } catch {
        sendOAuthError(res, 400, 'invalid_client_metadata', 'Malformed JSON body');
        return true;
      }
      const rawUris = parsed.redirect_uris;
      if (!Array.isArray(rawUris) || rawUris.length === 0) {
        sendOAuthError(res, 400, 'invalid_redirect_uri', 'redirect_uris must be a non-empty array');
        return true;
      }
      const redirectUris = [];
      for (const uri of rawUris) {
        if (typeof uri !== 'string' || !isAllowedRedirectUri(uri)) {
          sendOAuthError(res, 400, 'invalid_redirect_uri', 'Each redirect_uri must use https: or http://localhost|127.0.0.1');
          return true;
        }
        redirectUris.push(uri);
      }
      const authMethod = typeof parsed.token_endpoint_auth_method === 'string' ? parsed.token_endpoint_auth_method : 'none';
      if (!ALLOWED_AUTH_METHODS.has(authMethod)) {
        sendOAuthError(res, 400, 'invalid_client_metadata', 'Unsupported token_endpoint_auth_method');
        return true;
      }
      const grantTypes = Array.isArray(parsed.grant_types)
        ? parsed.grant_types.filter((g) => typeof g === 'string')
        : ['authorization_code', 'refresh_token'];
      if (grantTypes.length === 0 || grantTypes.some((g) => !ALLOWED_GRANT_TYPES.has(g)) || !grantTypes.includes('authorization_code')) {
        sendOAuthError(res, 400, 'invalid_client_metadata', 'Unsupported grant_types');
        return true;
      }
      const responseTypes = Array.isArray(parsed.response_types)
        ? parsed.response_types.filter((r) => typeof r === 'string')
        : ['code'];
      if (responseTypes.length !== 1 || responseTypes[0] !== 'code') {
        sendOAuthError(res, 400, 'invalid_client_metadata', 'response_types must be ["code"]');
        return true;
      }
      const clientName = typeof parsed.client_name === 'string' && parsed.client_name.trim()
        ? parsed.client_name.trim().slice(0, 200)
        : null;
      const scope = typeof parsed.scope === 'string' && parsed.scope.trim()
        ? parsed.scope.trim().slice(0, 200)
        : 'mcp:tools';

      const clientId = randomToken(18);
      const clientSecret = authMethod === 'none' ? null : randomToken(32);
      const createdAt = Date.now();
      await store.registerClient({
        clientId,
        clientSecretHash: clientSecret ? sha256Hex(clientSecret) : null,
        clientName,
        redirectUris,
        grantTypes,
        responseTypes,
        tokenEndpointAuthMethod: authMethod,
        scope,
        createdAt,
      });

      const resp = {
        client_id: clientId,
        client_id_issued_at: Math.floor(createdAt / 1000),
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: grantTypes,
        response_types: responseTypes,
        token_endpoint_auth_method: authMethod,
        scope,
      };
      if (clientSecret) {
        resp.client_secret = clientSecret;
        resp.client_secret_expires_at = 0;
      }
      sendJson(res, 201, resp);
      return true;
    }

    if (pathname === '/oauth/authorize') {
      if (method === 'GET') {
        const params = {
          clientId: url.searchParams.get('client_id') ?? '',
          redirectUri: url.searchParams.get('redirect_uri') ?? '',
          responseType: url.searchParams.get('response_type') ?? '',
          codeChallenge: url.searchParams.get('code_challenge') ?? '',
          codeChallengeMethod: url.searchParams.get('code_challenge_method') ?? '',
          scope: url.searchParams.get('scope') ?? 'mcp:tools',
          state: url.searchParams.get('state') ?? '',
          resource: url.searchParams.get('resource') ?? '',
        };
        const client = params.clientId ? await store.getClient(params.clientId) : null;
        if (!client) {
          sendHtml(res, 400, renderSimpleError('Invalid Client', 'Unknown or missing client_id.'));
          return true;
        }
        if (!params.redirectUri || !client.redirectUris.includes(params.redirectUri)) {
          sendHtml(res, 400, renderSimpleError('Invalid Redirect URI', 'redirect_uri is not registered for this client.'));
          return true;
        }
        if (params.responseType !== 'code') {
          redirectWithOAuthError(res, params.redirectUri, 'unsupported_response_type', 'Only response_type=code is supported', params.state);
          return true;
        }
        if (!params.codeChallenge || params.codeChallengeMethod !== 'S256') {
          redirectWithOAuthError(res, params.redirectUri, 'invalid_request', 'PKCE code_challenge with S256 is required', params.state);
          return true;
        }
        if (!getPassphraseHash?.()) {
          sendHtml(res, 503, renderSimpleError('Passphrase Not Configured', 'Run remote-cli init first.'));
          return true;
        }
        const csrfNonce = issueCsrf(client.clientId, params.redirectUri);
        sendHtml(res, 200, renderConsentPage({ client, params, csrfNonce }));
        return true;
      }

      if (method === 'POST') {
        const parsedBody = await parseFormOrJson(req);
        if (!parsedBody.ok) {
          sendHtml(res, parsedBody.status, renderSimpleError('Invalid Request', parsedBody.error));
          return true;
        }
        const form = parsedBody.data;
        const params = {
          clientId: form.client_id ?? '',
          redirectUri: form.redirect_uri ?? '',
          responseType: form.response_type ?? '',
          codeChallenge: form.code_challenge ?? '',
          codeChallengeMethod: form.code_challenge_method ?? '',
          scope: form.scope ?? 'mcp:tools',
          state: form.state ?? '',
          resource: form.resource ?? '',
        };
        const client = params.clientId ? await store.getClient(params.clientId) : null;
        if (!client) {
          sendHtml(res, 400, renderSimpleError('Invalid Client', 'Unknown or missing client_id.'));
          return true;
        }
        if (!params.redirectUri || !client.redirectUris.includes(params.redirectUri)) {
          sendHtml(res, 400, renderSimpleError('Invalid Redirect URI', 'redirect_uri is not registered for this client.'));
          return true;
        }
        if (params.responseType !== 'code') {
          redirectWithOAuthError(res, params.redirectUri, 'unsupported_response_type', 'Only response_type=code is supported', params.state);
          return true;
        }
        if (!params.codeChallenge || params.codeChallengeMethod !== 'S256') {
          redirectWithOAuthError(res, params.redirectUri, 'invalid_request', 'PKCE code_challenge with S256 is required', params.state);
          return true;
        }

        const csrf = form.csrf ?? '';
        if (!csrf || !consumeCsrf(csrf, client.clientId, params.redirectUri)) {
          const freshNonce = issueCsrf(client.clientId, params.redirectUri);
          sendHtml(res, 403, renderConsentPage({ client, params, csrfNonce: freshNonce, errorMessage: 'Session expired or invalid CSRF token. Please try again.' }));
          return true;
        }
        if (form.action === 'deny') {
          redirectWithOAuthError(res, params.redirectUri, 'access_denied', 'User denied the authorization request', params.state);
          return true;
        }

        const passphraseHash = getPassphraseHash?.();
        if (!passphraseHash) {
          sendHtml(res, 503, renderSimpleError('Passphrase Not Configured', 'Run remote-cli init first.'));
          return true;
        }

        const rKey = rateKeyFor(client.clientId, req);
        if (isRateLimited(rKey)) {
          const freshNonce = issueCsrf(client.clientId, params.redirectUri);
          sendHtml(res, 429, renderConsentPage({ client, params, csrfNonce: freshNonce, errorMessage: 'Too many failed passphrase attempts. Please wait 15 minutes.' }));
          return true;
        }
        const passphrase = form.passphrase ?? '';
        if (!passphrase || !verifyPassphrase(passphrase, passphraseHash)) {
          const failures = recordFailure(rKey);
          const freshNonce = issueCsrf(client.clientId, params.redirectUri);
          const status = failures >= RATE_LIMIT_MAX_ATTEMPTS ? 429 : 401;
          const errorMessage = failures >= RATE_LIMIT_MAX_ATTEMPTS
            ? 'Too many failed passphrase attempts. Please wait 15 minutes.'
            : 'Invalid passphrase. Please try again.';
          sendHtml(res, status, renderConsentPage({ client, params, csrfNonce: freshNonce, errorMessage }));
          return true;
        }

        rateLimits.delete(rKey);
        const rawCode = randomToken(32);
        await store.createCode({
          codeHash: sha256Hex(rawCode),
          clientId: client.clientId,
          redirectUri: params.redirectUri,
          codeChallenge: params.codeChallenge,
          codeChallengeMethod: 'S256',
          scope: params.scope || 'mcp:tools',
          resource: params.resource || null,
          expiresAt: Date.now() + AUTH_CODE_TTL_MS,
        });

        const target = new URL(params.redirectUri);
        target.searchParams.set('code', rawCode);
        if (params.state) target.searchParams.set('state', params.state);
        res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }

      sendOAuthError(res, 405, 'invalid_request', 'Method not allowed', { Allow: 'GET, POST' });
      return true;
    }

    if (pathname === '/oauth/token') {
      if (method !== 'POST') {
        sendOAuthError(res, 405, 'invalid_request', 'Method not allowed', { Allow: 'POST' });
        return true;
      }
      const parsedBody = await parseFormOrJson(req);
      if (!parsedBody.ok) {
        sendOAuthError(res, parsedBody.status, 'invalid_request', parsedBody.error);
        return true;
      }
      const body = parsedBody.data;
      const clientAuth = await authenticateClient(req, body, store);
      if (!clientAuth.ok) {
        sendOAuthError(res, clientAuth.status, clientAuth.error, clientAuth.description);
        return true;
      }
      const { client } = clientAuth;
      const grantType = body.grant_type;

      if (grantType === 'authorization_code') {
        const code = body.code;
        const redirectUri = body.redirect_uri;
        const codeVerifier = body.code_verifier;
        if (!code || !redirectUri || !codeVerifier) {
          sendOAuthError(res, 400, 'invalid_request', 'code, redirect_uri, and code_verifier are required');
          return true;
        }
        const consumed = await store.consumeCode(sha256Hex(code));
        if (!consumed) {
          sendOAuthError(res, 400, 'invalid_grant', 'Invalid, expired, or already used authorization code');
          return true;
        }
        if (consumed.clientId !== client.clientId || consumed.redirectUri !== redirectUri) {
          sendOAuthError(res, 400, 'invalid_grant', 'client_id or redirect_uri mismatch');
          return true;
        }
        if (!verifyPkceS256(codeVerifier, consumed.codeChallenge)) {
          sendOAuthError(res, 400, 'invalid_grant', 'PKCE code_verifier verification failed');
          return true;
        }
        const issued = await store.issueTokens({
          clientId: client.clientId,
          scope: consumed.scope || 'mcp:tools',
          resource: body.resource || consumed.resource || `${baseUrl}/mcp`,
        });
        sendJson(res, 200, {
          access_token: issued.access_token,
          token_type: issued.token_type,
          expires_in: issued.expires_in,
          refresh_token: issued.refresh_token,
          scope: issued.scope,
        });
        return true;
      }

      if (grantType === 'refresh_token') {
        const refreshToken = body.refresh_token;
        if (!refreshToken) {
          sendOAuthError(res, 400, 'invalid_request', 'refresh_token is required');
          return true;
        }
        const rotated = await store.rotateRefreshToken(sha256Hex(refreshToken));
        if (!rotated.ok) {
          sendOAuthError(res, 400, 'invalid_grant', `Refresh token ${rotated.reason}`);
          return true;
        }
        if (rotated.previous.clientId !== client.clientId) {
          await store.revokeToken(rotated.access_token);
          sendOAuthError(res, 400, 'invalid_grant', 'Refresh token client mismatch');
          return true;
        }
        sendJson(res, 200, {
          access_token: rotated.access_token,
          token_type: rotated.token_type,
          expires_in: rotated.expires_in,
          refresh_token: rotated.refresh_token,
          scope: rotated.scope,
        });
        return true;
      }

      sendOAuthError(res, 400, 'unsupported_grant_type', 'Only authorization_code and refresh_token are supported');
      return true;
    }

    if (pathname === '/oauth/revoke') {
      if (method !== 'POST') {
        sendOAuthError(res, 405, 'invalid_request', 'Method not allowed', { Allow: 'POST' });
        return true;
      }
      const parsedBody = await parseFormOrJson(req);
      if (parsedBody.ok && parsedBody.data.token) {
        await store.revokeToken(parsedBody.data.token);
      }
      sendJson(res, 200, { revoked: true });
      return true;
    }

    return false;
  };
}
