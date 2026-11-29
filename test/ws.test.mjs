// The hand-written WebSocket server, checked with raw frames (lengths 7/16/64-bit, fragments, ping, bad frames).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { randomBytes } from 'node:crypto';
import { acceptWebSocket } from '../lib/ws.mjs';

function clientFrame(opcode, payload, { fin = true, mask = true } = {}) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0, len]) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  if (len >= 126 && len < 65536) {
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else if (len >= 65536) {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = (fin ? 0x80 : 0) | opcode;
  if (!mask) return Buffer.concat([head, payload]);
  head[1] |= 0x80;
  const key = randomBytes(4);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= key[i & 3];
  return Buffer.concat([head, key, body]);
}

async function pair(t) {
  const got = [];
  let conn;
  const server = createServer();
  server.on('upgrade', (req, socket, head) => {
    conn = acceptWebSocket(req, socket, head);
    conn.on('message', (data, binary) => {
      got.push({ data, binary });
      conn.send(binary ? data : `echo:${data}`);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const sock = connect(server.address().port, '127.0.0.1');
  let buf = Buffer.alloc(0);
  sock.on('data', (d) => (buf = Buffer.concat([buf, d])));
  sock.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  const until = async (pred) => {
    const limit = Date.now() + 2000;
    while (!pred()) {
      if (Date.now() > limit) throw new Error('timeout');
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  await until(() => buf.includes('\r\n\r\n'));
  assert.match(buf.toString(), /^HTTP\/1\.1 101/);
  assert.match(buf.toString(), /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/); // RFC 6455 example
  buf = buf.subarray(buf.indexOf('\r\n\r\n') + 4);
  return { sock, got, until, read: () => buf, reset: () => (buf = Buffer.alloc(0)), conn: () => conn };
}

test('ws: 7-, 16- and 64-bit lengths, fragments and ping', async (t) => {
  const p = await pair(t);
  p.sock.write(clientFrame(1, Buffer.from('hi')));
  const mid = randomBytes(300);
  p.sock.write(clientFrame(2, mid));
  const big = randomBytes(70_000);
  p.sock.write(clientFrame(2, big));
  p.sock.write(clientFrame(1, Buffer.from('frag'), { fin: false }));
  p.sock.write(clientFrame(0, Buffer.from('mented')));
  await p.until(() => p.got.length === 4);
  assert.equal(p.got[0].data.toString(), 'hi');
  assert.equal(p.got[0].binary, false);
  assert.ok(p.got[1].data.equals(mid));
  assert.ok(p.got[2].data.equals(big));
  assert.equal(p.got[3].data.toString(), 'fragmented');
  // Server frames are unmasked; the 64-bit echo comes back intact.
  await p.until(() => p.read().length >= 4 + 2 + 4 + 300 + 10 + 70_000 + 2 + 16);
  const r = p.read();
  assert.equal(r[0], 0x81);
  assert.equal(r.subarray(2, 9).toString(), 'echo:hi');
  p.reset();
  p.sock.write(clientFrame(9, Buffer.from('p')));
  await p.until(() => p.read().length >= 3);
  assert.deepEqual([...p.read().subarray(0, 3)], [0x8a, 1, 0x70]); // pong with the same payload
  p.sock.destroy();
});

test('ws: an unmasked client frame closes with 1002; close handshake reports the code', async (t) => {
  const p = await pair(t);
  const closed = new Promise((r) => p.conn().on('close', (code) => r(code)));
  p.sock.write(clientFrame(1, Buffer.from('x'), { mask: false }));
  assert.equal(await closed, 1002);

  const q = await pair(t);
  const closed2 = new Promise((r) => q.conn().on('close', (code, reason) => r([code, reason])));
  const payload = Buffer.alloc(2 + 3);
  payload.writeUInt16BE(1000, 0);
  payload.write('bye', 2);
  q.sock.write(clientFrame(8, payload));
  assert.deepEqual(await closed2, [1000, 'bye']);
  q.sock.destroy();
});
