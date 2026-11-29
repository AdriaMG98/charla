// Minimal WebSocket server side (RFC 6455) for Node's http server. No dependencies.
// Enough for one browser tab sending small audio frames: text, binary, ping/pong, close, fragmentation.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_MESSAGE_BYTES = 1024 * 1024;

export const OPEN = 1;
export const CLOSING = 2;
export const CLOSED = 3;

/** Answers an HTTP upgrade request. Returns a connection, or null after writing an HTTP error. */
export function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (upgrade !== 'websocket' || typeof key !== 'string' || req.headers['sec-websocket-version'] !== '13') {
    rejectUpgrade(socket, 400, 'Bad Request');
    return null;
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  const conn = new Connection(socket);
  if (head && head.length) conn._feed(head);
  return conn;
}

export function rejectUpgrade(socket, status, text) {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // socket already gone
  }
  socket.destroy();
}

function frame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

export class Connection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.readyState = OPEN;
    this.buffer = Buffer.alloc(0);
    this.fragments = null; // { opcode, parts, size }
    this.closeTimer = null;
    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => this._feed(chunk));
    socket.on('end', () => socket.destroy()); // the peer went away (http sockets allow half-open)
    socket.on('close', () => this._finish(1006, ''));
    socket.on('error', () => this._finish(1006, ''));
  }

  send(data) {
    if (this.readyState !== OPEN) return;
    const binary = Buffer.isBuffer(data) || data instanceof Uint8Array;
    const payload = binary ? Buffer.from(data) : Buffer.from(String(data), 'utf8');
    this.socket.write(frame(binary ? 2 : 1, payload));
  }

  close(code = 1000, reason = '') {
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSING;
    const why = Buffer.from(String(reason).slice(0, 120), 'utf8');
    const payload = Buffer.alloc(2 + why.length);
    payload.writeUInt16BE(code, 0);
    why.copy(payload, 2);
    try {
      this.socket.write(frame(8, payload));
    } catch {
      // ignore
    }
    this._closeCode = code;
    this._closeReason = String(reason);
    this.closeTimer = setTimeout(() => this.socket.destroy(), 1000);
    this.closeTimer.unref?.();
  }

  _finish(code, reason) {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.emit('close', this._closeCode ?? code, this._closeReason ?? reason);
  }

  _fail(code) {
    this.close(code, '');
    this.socket.destroy();
  }

  _feed(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.readyState !== CLOSED) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE_BYTES)) return this._fail(1009);
        len = Number(big);
        offset = 10;
      }
      if (!masked) return this._fail(1002); // clients must mask
      if (len > MAX_MESSAGE_BYTES) return this._fail(1009);
      if (buf.length < offset + 4 + len) return;
      const mask = buf.subarray(offset, offset + 4);
      const payload = Buffer.from(buf.subarray(offset + 4, offset + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buffer = buf.subarray(offset + 4 + len);
      this._frame(fin, opcode, payload);
    }
  }

  _frame(fin, opcode, payload) {
    if (opcode === 8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      if (this.readyState === OPEN) {
        this._closeCode = code;
        this._closeReason = reason;
        this.readyState = CLOSING;
        try {
          this.socket.write(frame(8, payload.subarray(0, 2)));
        } catch {
          // ignore
        }
      }
      this.socket.end();
      this._finish(code, reason);
      return;
    }
    if (opcode === 9) {
      if (this.readyState === OPEN) this.socket.write(frame(10, payload));
      return;
    }
    if (opcode === 10) return;
    if (opcode === 1 || opcode === 2) {
      if (this.fragments) return this._fail(1002);
      if (fin) return this._deliver(opcode, payload);
      this.fragments = { opcode, parts: [payload], size: payload.length };
      return;
    }
    if (opcode === 0) {
      if (!this.fragments) return this._fail(1002);
      this.fragments.parts.push(payload);
      this.fragments.size += payload.length;
      if (this.fragments.size > MAX_MESSAGE_BYTES) return this._fail(1009);
      if (fin) {
        const { opcode: first, parts } = this.fragments;
        this.fragments = null;
        this._deliver(first, Buffer.concat(parts));
      }
      return;
    }
    this._fail(1002);
  }

  _deliver(opcode, payload) {
    if (this.readyState !== OPEN) return;
    this.emit('message', payload, opcode === 2);
  }
}
