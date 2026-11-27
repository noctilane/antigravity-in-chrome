const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

export function encodeNativeMessage(message, maxBytes = DEFAULT_MAX_BYTES) {
  const json = typeof message === 'string' ? message : JSON.stringify(message);
  const body = Buffer.from(json, 'utf8');
  if (body.length > maxBytes) {
    throw new Error(`Native message exceeds maximum size (${body.length} > ${maxBytes})`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export class NativeMessageDecoder {
  constructor({ maxBytes = DEFAULT_MAX_BYTES } = {}) {
    this.maxBytes = maxBytes;
    this._buffer = Buffer.alloc(0);
  }

  push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this._buffer = this._buffer.length === 0 ? incoming : Buffer.concat([this._buffer, incoming]);
    const messages = [];

    while (this._buffer.length >= 4) {
      const msgLen = this._buffer.readUInt32LE(0);
      if (msgLen > this.maxBytes) {
        this._buffer = Buffer.alloc(0);
        throw new Error(`Incoming native message too large: ${msgLen} bytes`);
      }
      if (this._buffer.length < 4 + msgLen) break;

      const rawJson = this._buffer.subarray(4, 4 + msgLen).toString('utf8');
      this._buffer = this._buffer.subarray(4 + msgLen);
      messages.push(JSON.parse(rawJson));
    }

    return messages;
  }
}

export function attachNativeStream(readable, writable, { onMessage, onError, onClose, maxBytes } = {}) {
  const decoder = new NativeMessageDecoder({ maxBytes });
  readable.on('data', (chunk) => {
    try {
      const msgs = decoder.push(chunk);
      for (const msg of msgs) {
        onMessage?.(msg);
      }
    } catch (err) {
      onError?.(err);
    }
  });
  readable.on('error', (err) => onError?.(err));
  readable.on('end', () => onClose?.());
  readable.on('close', () => onClose?.());

  return {
    send(msg) {
      writable.write(encodeNativeMessage(msg, maxBytes));
    },
  };
}
