// Zero-dependency Streamable HTTP MCP server + OAuth 2.1 wrapper for dsh-subagent.
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createDefaultManager, createMcpServer } from './mcp-server.mjs';
import {
  OAuthStore,
  authenticateBearer,
  createOAuthHandler,
  readBody,
  resolvePublicBaseUrl,
  sendJson,
} from './oauth-server.mjs';

const MAX_MCP_BODY_BYTES = 1024 * 1024;

function wantsSseOnly(acceptHeader) {
  if (typeof acceptHeader !== 'string' || !acceptHeader.trim()) return false;
  const lower = acceptHeader.toLowerCase();
  return lower.includes('text/event-stream') && !lower.includes('application/json') && !lower.includes('*/*');
}

function sendMcpJsonOrSse(req, res, payload) {
  if (wantsSseOnly(req.headers.accept)) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    const items = Array.isArray(payload) ? payload : [payload];
    for (const item of items) {
      res.write(`event: message\ndata: ${JSON.stringify(item)}\n\n`);
    }
    res.end();
    return;
  }
  sendJson(res, 200, payload);
}

export async function startRemoteMcpServer({
  home = process.env.DSH_SUBAGENT_HOME || path.join(os.homedir(), '.dsh-subagent'),
  host = '127.0.0.1',
  port = 8797,
  publicBaseUrl,
  passphraseHash,
  allowRemoteConnect = false,
  manager,
  store,
  onLog,
} = {}) {
  const mgr = manager || createDefaultManager({ home });
  const oauthStore = store || new OAuthStore({ filePath: path.join(home, 'oauth-store.json') });
  await oauthStore.init();

  const excludeTools = allowRemoteConnect ? ['app_save_model_config'] : ['app_save_model_config', 'dsh_connect'];
  const mcp = createMcpServer({ manager: mgr, excludeTools });
  const getPassphraseHash = typeof passphraseHash === 'function' ? passphraseHash : () => passphraseHash;
  const oauthHandler = createOAuthHandler({
    store: oauthStore,
    getPassphraseHash,
    publicBaseUrl,
    host,
    port,
  });

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    res.on('finish', () => {
      onLog?.(`[dsh-subagent-mcp] ${method} ${pathname} -> ${res.statusCode}`);
    });

    try {
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { status: 'ok', service: 'dsh-subagent', version: '0.1.0' });
        return;
      }

      if (await oauthHandler(req, res)) {
        return;
      }

      if (pathname === '/mcp') {
        const baseUrl = resolvePublicBaseUrl(req, { publicBaseUrl, host, port });
        const auth = await authenticateBearer(req, res, oauthStore, baseUrl);
        if (!auth.ok) return;

        if (method === 'GET') {
          res.writeHead(405, {
            'Content-Type': 'application/json; charset=utf-8',
            Allow: 'POST, DELETE',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed; use POST /mcp (stateless Streamable HTTP).' },
            id: null,
          }));
          return;
        }

        if (method === 'DELETE') {
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }

        if (method === 'POST') {
          let raw;
          try {
            raw = await readBody(req, MAX_MCP_BODY_BYTES);
          } catch (err) {
            sendJson(res, err?.statusCode || 400, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: err?.message || 'Failed to read body' },
            });
            return;
          }

          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            sendJson(res, 400, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Parse error: invalid JSON' },
            });
            return;
          }

          if (Array.isArray(parsed)) {
            if (parsed.length === 0) {
              sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Empty batch' } });
              return;
            }
            const responses = [];
            for (const msg of parsed) {
              const r = await mcp.handleMessage(msg);
              if (r !== null) responses.push(r);
            }
            if (responses.length === 0) {
              res.writeHead(202, { 'Cache-Control': 'no-store' });
              res.end();
              return;
            }
            sendMcpJsonOrSse(req, res, responses);
            return;
          }

          const response = await mcp.handleMessage(parsed);
          if (response === null) {
            res.writeHead(202, { 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          sendMcpJsonOrSse(req, res, response);
          return;
        }

        res.writeHead(405, { Allow: 'POST, DELETE' });
        res.end();
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error', message: err?.message || String(err) });
      }
    }
  });

  const boundPort = await new Promise((resolve, reject) => {
    const onErr = (err) => {
      server.off('listening', onListen);
      reject(err);
    };
    const onListen = () => {
      server.off('error', onErr);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onErr);
    server.once('listening', onListen);
    server.listen(port, host);
  });

  return {
    server,
    host,
    port: boundPort,
    store: oauthStore,
    manager: mgr,
    mcp,
    close: () =>
      new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
