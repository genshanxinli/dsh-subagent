// Zero-dependency RFC 6455 WebSocket client for Node >= 20.
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const WS_CONNECTING = 0;
export const WS_OPEN = 1;
export const WS_CLOSING = 2;
export const WS_CLOSED = 3;

function toHttpUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (u.protocol === 'ws:') u.protocol = 'http:';
  else if (u.protocol === 'wss:') u.protocol = 'https:';
  else if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Unsupported WebSocket protocol: ${u.protocol}`);
  }
  return u;
}

function encodeFrame(opcode, payloadBuf, fin = true) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = payload.length;
  const maskKey = randomBytes(4);

  let headerLen = 2 + 4;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  maskKey.copy(out, offset);
  offset += 4;

  for (let i = 0; i < len; i++) {
    out[offset + i] = payload[i] ^ maskKey[i & 3];
  }
  return out;
}

class MinimalWebSocket extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.readyState = WS_OPEN;
    this._closeSent = false;
    this._closeEmitted = false;
    this._buf = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => {
      if (this.readyState === WS_CLOSED) return;
      if (this.listenerCount('error') > 0) this.emit('error', err);
      this._finishClose(1006, err?.message || 'socket error');
    });
    socket.on('close', () => {
      this._finishClose(1006, 'connection closed');
    });
    socket.on('end', () => {
      if (!this._closeEmitted) {
        this._finishClose(1000, '');
      }
    });
  }

  send(data) {
    if (this.readyState !== WS_OPEN) {
      throw new Error('WebSocket is not open');
    }
    const isBuf = Buffer.isBuffer(data);
    const frame = encodeFrame(isBuf ? 0x2 : 0x1, isBuf ? data : Buffer.from(String(data), 'utf8'));
    this.socket.write(frame);
  }

  ping(data = Buffer.alloc(0)) {
    if (this.readyState !== WS_OPEN) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    this.socket.write(encodeFrame(0x9, payload));
  }

  close(code = 1000, reason = '') {
    if (this.readyState === WS_CLOSED || this.readyState === WS_CLOSING) return;
    this.readyState = WS_CLOSING;
    if (!this._closeSent && this.socket.writable) {
      this._closeSent = true;
      const reasonBuf = Buffer.from(String(reason || ''), 'utf8');
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.socket.write(encodeFrame(0x8, payload));
      } catch {
        /* ignore write on closing socket */
      }
    }
    try {
      this.socket.end();
    } catch {
      /* ignore */
    }
    const timer = setTimeout(() => {
      try {
        this.socket.destroy();
      } catch {
        /* ignore */
      }
      this._finishClose(code, reason);
    }, 250);
    timer.unref?.();
  }

  _finishClose(code, reason) {
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this.readyState = WS_CLOSED;
    this.emit('close', { code, reason });
  }

  _onData(chunk) {
    if (!chunk || chunk.length === 0 || this.readyState === WS_CLOSED) return;
    this._buf = this._buf.length === 0 ? chunk : Buffer.concat([this._buf, chunk]);

    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this._buf.length < 4) return;
        len = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this._buf.length < 10) return;
        const bigLen = this._buf.readBigUInt64BE(2);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          this.close(1009, 'frame too large');
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this._buf.length < offset + maskLen + len) return;

      let maskKey = null;
      if (masked) {
        maskKey = this._buf.subarray(offset, offset + 4);
        offset += 4;
      }

      let payload = this._buf.subarray(offset, offset + len);
      this._buf = this._buf.subarray(offset + len);

      if (masked && maskKey) {
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      }

      if (opcode === 0x8) {
        // Close frame
        let code = 1005;
        let reason = '';
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          reason = payload.subarray(2).toString('utf8');
        }
        if (!this._closeSent && this.socket.writable) {
          this._closeSent = true;
          try {
            this.socket.write(encodeFrame(0x8, payload.subarray(0, 2)));
          } catch {
            /* ignore */
          }
        }
        try {
          this.socket.end();
        } catch {
          /* ignore */
        }
        this._finishClose(code, reason);
        return;
      }

      if (opcode === 0x9) {
        // Ping -> Pong
        if (this.readyState === WS_OPEN && this.socket.writable) {
          try {
            this.socket.write(encodeFrame(0xa, payload));
          } catch {
            /* ignore */
          }
        }
        continue;
      }

      if (opcode === 0xa) {
        this.emit('pong', payload);
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        if (opcode !== 0x0) {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
        } else {
          if (this._fragOpcode === null) {
            this.close(1002, 'unexpected continuation frame');
            return;
          }
          this._fragChunks.push(payload);
        }

        if (fin) {
          const full = this._fragChunks.length === 1 ? this._fragChunks[0] : Buffer.concat(this._fragChunks);
          const msgOp = this._fragOpcode;
          this._fragOpcode = null;
          this._fragChunks = [];
          this.emit('message', msgOp === 0x1 ? full.toString('utf8') : full);
        }
      } else {
        this.close(1002, `unsupported opcode ${opcode}`);
        return;
      }
    }
  }
}

export function connectWebSocket(rawUrl, { headers = {}, signal, timeoutMs = 10000 } = {}) {
  const url = toHttpUrl(rawUrl);
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('WebSocket connection aborted'));
  }

  const key = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(`${key}${WS_GUID}`, 'utf8').digest('base64');

  const cleanHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v !== undefined && v !== null) cleanHeaders[k] = String(v);
  }
  cleanHeaders.connection = 'Upgrade';
  cleanHeaders.upgrade = 'websocket';
  cleanHeaders['sec-websocket-version'] = '13';
  cleanHeaders['sec-websocket-key'] = key;

  const mod = url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanupHandshake = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupHandshake();
      reject(err);
    };

    const req = mod.request(url, {
      method: 'GET',
      headers: cleanHeaders,
      agent: false,
    });

    const onAbort = () => {
      const err = signal.reason instanceof Error ? signal.reason : new Error('WebSocket connection aborted');
      req.destroy(err);
      fail(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const err = new Error(`WebSocket handshake timed out after ${timeoutMs}ms`);
        req.destroy(err);
        fail(err);
      }, timeoutMs);
      timer.unref?.();
    }

    req.on('error', (err) => fail(err));

    req.on('response', (res) => {
      const chunks = [];
      let bytes = 0;
      res.on('data', (c) => {
        if (bytes < 4096) {
          chunks.push(c);
          bytes += c.length;
        }
      });
      res.on('end', () => {
        const snippet = Buffer.concat(chunks).toString('utf8').slice(0, 512).trim();
        const err = new Error(`WebSocket upgrade rejected with HTTP ${res.statusCode}${snippet ? `: ${snippet}` : ''}`);
        err.status = res.statusCode;
        fail(err);
      });
    });

    req.on('upgrade', (res, socket, head) => {
      const accept = res.headers['sec-websocket-accept'];
      if (accept !== expectedAccept) {
        socket.destroy();
        fail(new Error('WebSocket upgrade failed: invalid Sec-WebSocket-Accept header'));
        return;
      }
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      cleanupHandshake();

      socket.pause();
      const ws = new MinimalWebSocket(socket);
      if (signal) {
        if (signal.aborted) {
          ws.close(1000, 'aborted');
        } else {
          const onLiveAbort = () => ws.close(1000, 'aborted');
          signal.addEventListener('abort', onLiveAbort, { once: true });
          ws.once('close', () => signal.removeEventListener('abort', onLiveAbort));
        }
      }
      resolve(ws);
      queueMicrotask(() => {
        if (ws.readyState !== WS_CLOSED) {
          if (head && head.length > 0) ws._onData(head);
          socket.resume();
        }
      });
    });

    req.end();
  });
}

export default connectWebSocket;
