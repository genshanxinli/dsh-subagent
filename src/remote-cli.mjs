#!/usr/bin/env node
// Remote HTTP + OAuth 2.1 server CLI for dsh-subagent (Gemini Web / Connected Apps).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultManager } from './mcp-server.mjs';
import { startRemoteMcpServer } from './http-mcp-server.mjs';
import { OAuthStore, hashPassphrase } from './oauth-server.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getHome() {
  return process.env.DSH_SUBAGENT_HOME || path.join(os.homedir(), '.dsh-subagent');
}

function getConfigPath(home = getHome()) {
  return path.join(home, 'remote-config.json');
}

async function readRemoteConfig(home = getHome()) {
  try {
    const raw = await fs.readFile(getConfigPath(home), 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function writeRemoteConfig(cfg, home = getHome()) {
  const filePath = getConfigPath(home);
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  await fs.rename(tmp, filePath);
}

function generateReadablePassphrase() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(24);
  let out = '';
  for (let i = 0; i < 24; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (key === 'allow-remote-connect') {
        flags.allowRemoteConnect = true;
      } else if (i + 1 < args.length) {
        flags[key] = args[++i];
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

async function cmdInit(args) {
  const { flags } = parseFlags(args);
  const home = getHome();
  const existing = await readRemoteConfig(home);
  const passphrase = flags.passphrase || generateReadablePassphrase();
  const host = flags.host || existing.host || '127.0.0.1';
  const port = Number(flags.port ?? existing.port ?? 8797);
  const publicBaseUrl = flags['public-url'] !== undefined
    ? String(flags['public-url']).replace(/\/+$/, '')
    : (existing.publicBaseUrl || '');
  const allowRemoteConnect = Boolean(flags.allowRemoteConnect ?? existing.allowRemoteConnect ?? false);

  const next = {
    host,
    port,
    publicBaseUrl,
    passphraseHash: hashPassphrase(passphrase),
    allowRemoteConnect,
    updatedAt: new Date().toISOString(),
  };
  await writeRemoteConfig(next, home);
  const store = new OAuthStore({ filePath: path.join(home, 'oauth-store.json') });
  await store.init();

  const endpointHint = publicBaseUrl ? `${publicBaseUrl}/mcp` : `http://${host}:${port}/mcp`;
  process.stdout.write([
    `Initialized dsh-subagent remote MCP config at ${getConfigPath(home)}`,
    `Listen: ${host}:${port}`,
    `Public Base URL: ${publicBaseUrl || '(auto from Host / X-Forwarded-Host)'}`,
    `MCP Endpoint: ${endpointHint}`,
    `One-time Passphrase (save this now; only scrypt hash is stored): ${passphrase}`,
    '',
    'Next steps:',
    `  1. Start/install service: node ${path.join(PLUGIN_ROOT, 'src', 'remote-cli.mjs')} install-service`,
    `  2. Expose HTTPS via Tailscale Funnel (e.g. port 8443): tailscale funnel --bg --https=8443 ${port}`,
    `  3. Add ${endpointHint} in gemini.google.com -> Connected Apps -> Custom Apps`,
    '',
  ].join('\n'));
}

async function cmdSetPassphrase(args) {
  const { flags, positional } = parseFlags(args);
  const home = getHome();
  const existing = await readRemoteConfig(home);
  const passphrase = flags.passphrase || positional[0];
  if (!passphrase) {
    throw new Error('Usage: remote-cli set-passphrase <passphrase> | --passphrase <passphrase>');
  }
  const next = {
    host: existing.host || '127.0.0.1',
    port: existing.port || 8797,
    publicBaseUrl: existing.publicBaseUrl || '',
    allowRemoteConnect: Boolean(existing.allowRemoteConnect),
    ...existing,
    passphraseHash: hashPassphrase(passphrase),
    updatedAt: new Date().toISOString(),
  };
  await writeRemoteConfig(next, home);
  process.stdout.write(`Updated passphrase hash in ${getConfigPath(home)}\n`);
}

async function cmdServe(args) {
  const { flags } = parseFlags(args);
  const home = getHome();
  const cfg = await readRemoteConfig(home);
  if (!cfg.passphraseHash) {
    throw new Error(`Passphrase not initialized in ${getConfigPath(home)}. Run "init" first.`);
  }
  const host = flags.host || process.env.DSH_MCP_HOST || cfg.host || '127.0.0.1';
  const port = Number(flags.port ?? process.env.DSH_MCP_PORT ?? cfg.port ?? 8797);
  const publicBaseUrl = flags['public-url'] ?? process.env.DSH_MCP_PUBLIC_URL ?? cfg.publicBaseUrl ?? '';
  const allowRemoteConnect = Boolean(flags.allowRemoteConnect ?? cfg.allowRemoteConnect ?? false);

  const handle = await startRemoteMcpServer({
    home,
    host,
    port,
    publicBaseUrl,
    passphraseHash: cfg.passphraseHash,
    allowRemoteConnect,
    onLog: (line) => process.stderr.write(`${line}\n`),
  });

  process.stderr.write(`[dsh-subagent-mcp] Listening on http://${handle.host}:${handle.port}/mcp (publicBaseUrl=${publicBaseUrl || 'auto'})\n`);

  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdInstallService() {
  const home = getHome();
  const cfg = await readRemoteConfig(home);
  if (!cfg.passphraseHash) {
    throw new Error(`Passphrase not initialized in ${getConfigPath(home)}. Run "init" first.`);
  }
  const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
  const unitPath = path.join(unitDir, 'dsh-subagent-mcp.service');
  await fs.mkdir(unitDir, { recursive: true });
  const cliPath = path.join(PLUGIN_ROOT, 'src', 'remote-cli.mjs');
  const unit = `[Unit]
Description=DSH Subagent Remote Streamable HTTP + OAuth 2.1 MCP Server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${PLUGIN_ROOT}
ExecStart=${process.execPath} ${cliPath} serve
Environment=DSH_SUBAGENT_HOME=${home}
Environment=PATH=${path.dirname(process.execPath)}:${path.join(os.homedir(), '.npm-global', 'bin')}:/usr/local/bin:/usr/bin:/bin
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
  await fs.writeFile(unitPath, unit, 'utf8');
  execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
  execFileSync('systemctl', ['--user', 'enable', '--now', 'dsh-subagent-mcp.service'], { stdio: 'inherit' });
  const active = execFileSync('systemctl', ['--user', 'is-active', 'dsh-subagent-mcp.service'], { encoding: 'utf8' }).trim();
  process.stdout.write(`Installed ${unitPath} (status: ${active})\n`);
}

async function cmdStatus() {
  const home = getHome();
  const cfg = await readRemoteConfig(home);
  const host = cfg.host || '127.0.0.1';
  const port = cfg.port || 8797;
  let health = null;
  try {
    const r = await fetch(`http://${host}:${port}/health`);
    health = await r.json();
  } catch (err) {
    health = { error: err?.message || String(err) };
  }
  let systemdStatus = 'unknown';
  try {
    systemdStatus = execFileSync('systemctl', ['--user', 'is-active', 'dsh-subagent-mcp.service'], { encoding: 'utf8' }).trim();
  } catch (err) {
    systemdStatus = (err?.stdout || 'inactive').toString().trim();
  }
  const store = new OAuthStore({ filePath: path.join(home, 'oauth-store.json') });
  const oauthStats = await store.stats();
  const mgr = createDefaultManager({ home });
  const backendStatus = await mgr.status();

  process.stdout.write(`${JSON.stringify({
    configPath: getConfigPath(home),
    configured: Boolean(cfg.passphraseHash),
    listen: `http://${host}:${port}`,
    publicBaseUrl: cfg.publicBaseUrl || null,
    systemdService: systemdStatus,
    health,
    oauth: oauthStats,
    dsh: backendStatus,
  }, null, 2)}\n`);
}

function printHelp() {
  process.stdout.write(`Usage: node src/remote-cli.mjs <command> [options]

Commands:
  init [--passphrase <p>] [--host 127.0.0.1] [--port 8797] [--public-url <url>] [--allow-remote-connect]
  set-passphrase <passphrase>
  serve [--host 127.0.0.1] [--port 8797] [--public-url <url>] [--allow-remote-connect]
  install-service
  status
`);
}

const [, , cmd, ...rest] = process.argv;
(async () => {
  switch (cmd) {
    case 'init': await cmdInit(rest); break;
    case 'set-passphrase': await cmdSetPassphrase(rest); break;
    case 'serve': await cmdServe(rest); break;
    case 'install-service': await cmdInstallService(); break;
    case 'status': await cmdStatus(); break;
    default: printHelp(); if (cmd && cmd !== '--help' && cmd !== '-h') process.exitCode = 1;
  }
})().catch((err) => {
  process.stderr.write(`${err?.message || err}\n`);
  process.exitCode = 1;
});
