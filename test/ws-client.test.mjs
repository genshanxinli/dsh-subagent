import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { connectWebSocket } from '../src/ws-client.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function buildServerFrame(opcode, payloadBuf, fin = true) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (len < 126) {
    out[1] = len;
    payload.copy(out, 2);
  } else if (len <= 0xffff) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
    payload.copy(out, 4);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    payload.copy(out, 10);
  }
  return out;
}

function attachFrameReader(socket, onFrame) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const raw = buf.subarray(offset, offset + len);
      buf = buf.subarray(offset + len);
      const payload = Buffer.allocUnsafe(len);
      if (masked && maskKey) {
        for (let i = 0; i < len; i++) payload[i] = raw[i] ^ maskKey[i & 3];
      } else {
        raw.copy(payload);
      }
      onFrame({ opcode, masked, payload });
    }
  });
}

function writeHandshake(req, socket, extraData) {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`, 'utf8').digest('base64');
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n');
  if (extraData && extraData.length > 0) {
    socket.write(Buffer.concat([Buffer.from(lines, 'utf8'), extraData]));
  } else {
    socket.write(lines);
  }
}

const servers = [];
afterEach(async () => {
  while (servers.length) {
    const s = servers.pop();
    const p = new Promise((r) => s.close(() => r()));
    s.closeAllConnections?.();
    await p;
  }
});

test('ws-client handles cookie header, upgrade head bytes, small/16-bit/64-bit frames, fragmentation, and ping/pong', async () => {
  const receivedFrames = [];
  let seenCookie = null;

  const server = http.createServer();
  servers.push(server);
  server.on('upgrade', (req, socket) => {
    seenCookie = req.headers.cookie;
    // Piggyback an initial frame directly into the upgrade response packet (arrives in client `head`)
    const headFrame = buildServerFrame(0x1, 'hello-from-head');
    writeHandshake(req, socket, headFrame);

    attachFrameReader(socket, ({ opcode, masked, payload }) => {
      assert.equal(masked, true, 'client frames must be masked');
      receivedFrames.push({ opcode, text: opcode === 0x1 ? payload.toString('utf8') : payload });

      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x1) {
        const text = payload.toString('utf8');
        if (text === 'trigger-multi') {
          // Two frames in one TCP chunk + medium 500B + large 70KB
          const med = 'M'.repeat(500);
          const big = 'B'.repeat(70000);
          const combined = Buffer.concat([
            buildServerFrame(0x1, 'chunk-1'),
            buildServerFrame(0x1, med),
            buildServerFrame(0x1, big),
          ]);
          socket.write(combined);
        } else if (text === 'trigger-frag-and-ping') {
          socket.write(buildServerFrame(0x1, 'part-1-', false));
          socket.write(buildServerFrame(0x9, 'ping-payload'));
          socket.write(buildServerFrame(0x0, 'part-2', true));
        }
      }
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/api/remote.mux`;

  const messages = [];
  const ws = await connectWebSocket(url, { headers: { cookie: 'dsh-auth-1=tok' } });
  try {
    ws.on('message', (m) => messages.push(m));

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(seenCookie, 'dsh-auth-1=tok');
    assert.deepEqual(messages, ['hello-from-head']);

    ws.send('trigger-multi');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(messages[1], 'chunk-1');
    assert.equal(messages[2], 'M'.repeat(500));
    assert.equal(messages[3], 'B'.repeat(70000));

    ws.send('trigger-frag-and-ping');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(messages[4], 'part-1-part-2');
    assert.ok(receivedFrames.some((f) => f.opcode === 0xa && f.text.toString('utf8') === 'ping-payload'));

    // Client -> server >65535 bytes frame
    const bigClientPayload = 'C'.repeat(70000);
    ws.send(bigClientPayload);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(receivedFrames.some((f) => f.opcode === 0x1 && f.text === bigClientPayload));
  } finally {
    ws.close(1000, 'done');
  }
});

test('ws-client rejects non-101 HTTP status with .status and respects AbortSignal', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('unauthorized');
  });
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/api/remote.mux`;

  await assert.rejects(
    () => connectWebSocket(url),
    (err) => err.status === 401 && /401/.test(err.message),
  );

  const ac = new AbortController();
  ac.abort(new Error('cancelled before connect'));
  await assert.rejects(() => connectWebSocket(url, { signal: ac.signal }), /cancelled before connect/);
});
