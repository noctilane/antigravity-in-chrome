import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

export function encodeWsFrame(opcode, payload, { mask = false, fin = true } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '', 'utf8');
  const len = body.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const maskKey = mask ? crypto.randomBytes(4) : null;
  const frame = Buffer.allocUnsafe(headerLen + (mask ? 4 : 0) + len);
  frame[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  let offset = 2;
  const maskBit = mask ? 0x80 : 0x00;
  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len <= 0xffff) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (mask && maskKey) {
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      frame[offset + i] = body[i] ^ maskKey[i & 3];
    }
  } else {
    body.copy(frame, offset);
  }
  return frame;
}

// Keeps the socket paused (adding a 'data' listener does not resume an explicitly paused
// stream) until the caller has attached its 'message' listeners, then replays `head`.
function startDeferred(conn, head) {
  if (head && head.length > 0) conn._buffer = Buffer.from(head);
  setImmediate(() => {
    if (conn.readyState === 3) return;
    conn._onData(Buffer.alloc(0));
    conn.socket.resume();
  });
}

export class WsConnection extends EventEmitter {
  constructor(socket, { isClient = false, maxPayloadBytes = 64 * 1024 * 1024 } = {}) {
    super();
    this.socket = socket;
    this.isClient = isClient;
    this.maxPayloadBytes = maxPayloadBytes;
    this.readyState = 1; // OPEN
    this._buffer = Buffer.alloc(0);
    // Chunks are only concatenated once enough bytes for the next frame have arrived;
    // concatenating on every chunk is O(n^2) for multi-MB frames (screenshots, GIFs).
    this._pending = [];
    this._pendingLen = 0;
    this._needed = 2;
    this._fragments = [];
    this._fragmentOpcode = null;
    this._fragmentBytes = 0;

    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => this._onData(chunk));
    // A broken peer (EPIPE/ECONNRESET) must only end this connection. Re-emitting 'error' with no
    // listener attached would throw and take the whole bridge process down.
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) this.emit('error', err);
      socket.destroy();
    });
    // Sockets handed over by http.Server allow half-open: without this a peer that exits without
    // a close frame leaves the connection looking open until the next write fails.
    socket.on('end', () => {
      if (!socket.destroyed) socket.destroy();
    });
    socket.on('close', () => {
      const wasOpen = this.readyState !== 3;
      this.readyState = 3;
      if (wasOpen) this.emit('close', 1006, '');
    });
  }

  send(data) {
    if (this.readyState !== 1) throw new Error('WebSocket is not open');
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    this.socket.write(encodeWsFrame(OPCODE_TEXT, text, { mask: this.isClient }));
  }

  ping(payload = '') {
    if (this.readyState !== 1) return;
    this.socket.write(encodeWsFrame(OPCODE_PING, payload, { mask: this.isClient }));
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.socket.write(encodeWsFrame(OPCODE_CLOSE, payload, { mask: this.isClient }), () => {
        this.socket.end();
        setTimeout(() => this.socket.destroy(), 20).unref?.();
      });
    } catch {
      this.socket.destroy();
    }
    this.readyState = 3;
    this.emit('close', code, reason);
  }

  _onData(chunk) {
    if (chunk.length > 0) {
      this._pending.push(chunk);
      this._pendingLen += chunk.length;
    }
    if (this._buffer.length + this._pendingLen < this._needed) return;
    if (this._pending.length > 0) {
      this._buffer =
        this._buffer.length === 0 && this._pending.length === 1
          ? this._pending[0]
          : Buffer.concat([this._buffer, ...this._pending], this._buffer.length + this._pendingLen);
      this._pending = [];
      this._pendingLen = 0;
    }
    this._needed = 2;

    while (this._buffer.length >= 2) {
      const first = this._buffer[0];
      const second = this._buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLen = second & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < 4) {
          this._needed = 4;
          return;
        }
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) {
          this._needed = 10;
          return;
        }
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.close(1009, 'Message too big');
          this.socket.destroy();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.close(1009, 'Message too big');
        this.socket.destroy();
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (this._buffer.length < totalFrameLen) {
        this._needed = totalFrameLen;
        return;
      }

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const maskOffset = offset;
        const dataOffset = offset + 4;
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = this._buffer[dataOffset + i] ^ this._buffer[maskOffset + (i & 3)];
        }
      } else {
        this._buffer.copy(payload, 0, offset, offset + payloadLen);
      }

      this._buffer = this._buffer.subarray(totalFrameLen);
      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === OPCODE_PING) {
      if (this.readyState === 1) {
        this.socket.write(encodeWsFrame(OPCODE_PONG, payload, { mask: this.isClient }));
      }
      this.emit('ping', payload);
      return;
    }
    if (opcode === OPCODE_PONG) {
      this.emit('pong', payload);
      return;
    }
    if (opcode === OPCODE_CLOSE) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      if (this.readyState === 1) {
        this.readyState = 3;
        try {
          this.socket.write(encodeWsFrame(OPCODE_CLOSE, payload.subarray(0, 2), { mask: this.isClient }), () => {
            this.socket.end();
            setTimeout(() => this.socket.destroy(), 20).unref?.();
          });
        } catch {
          this.socket.destroy();
        }
        this.emit('close', code, reason);
      }
      return;
    }

    if (opcode === OPCODE_CONTINUATION) {
      if (this._fragmentOpcode === null) {
        this.close(1002, 'Unexpected continuation frame');
        return;
      }
      this._fragmentBytes += payload.length;
      if (this._fragmentBytes > this.maxPayloadBytes) {
        this.close(1009, 'Fragmented message too big');
        return;
      }
      this._fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragments);
        const finalOp = this._fragmentOpcode;
        this._fragments = [];
        this._fragmentOpcode = null;
        this._fragmentBytes = 0;
        this._emitMessage(finalOp, full);
      }
      return;
    }

    if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
      if (!fin) {
        this._fragmentOpcode = opcode;
        this._fragments = [payload];
        this._fragmentBytes = payload.length;
        return;
      }
      this._emitMessage(opcode, payload);
    }
  }

  _emitMessage(opcode, buffer) {
    if (opcode === OPCODE_TEXT) {
      this.emit('message', buffer.toString('utf8'), false);
    } else {
      this.emit('message', buffer, true);
    }
  }
}

export function upgradeToWebSocket(req, socket, head, options = {}) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }

  if (typeof options.verifyOrigin === 'function') {
    const origin = req.headers.origin || '';
    if (!options.verifyOrigin(origin, req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return null;
    }
  }

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n'),
  );

  socket.pause();
  const conn = new WsConnection(socket, { isClient: false, maxPayloadBytes: options.maxPayloadBytes });
  startDeferred(conn, head);
  return conn;
}

export function connectWebSocket(urlString, { socketPath, createConnection, headers = {}, maxPayloadBytes } = {}) {
  const url = new URL(urlString);
  const key = crypto.randomBytes(16).toString('base64');
  const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');

  return new Promise((resolve, reject) => {
    const endpoint = createConnection
      ? { createConnection }
      : socketPath
        ? { socketPath }
        : { hostname: url.hostname, port: url.port || 80 };
    const req = http.request({
      ...endpoint,
      path: url.pathname + url.search,
      method: 'GET',
      headers: {
        Host: url.host || 'localhost',
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers,
      },
    });

    req.once('upgrade', (res, socket, head) => {
      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy();
        reject(new Error('Invalid Sec-WebSocket-Accept header'));
        return;
      }
      socket.pause();
      const conn = new WsConnection(socket, { isClient: true, maxPayloadBytes });
      resolve(conn);
      startDeferred(conn, head);
    });

    req.once('response', (res) => {
      res.resume();
      reject(new Error(`Unexpected HTTP status ${res.statusCode} during WebSocket upgrade`));
    });

    req.once('error', reject);
    req.end();
  });
}
