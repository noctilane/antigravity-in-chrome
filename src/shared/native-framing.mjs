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
    this._discard = 0; // bytes of an oversize message still to skip
    // Defer concatenation until the next message is complete (avoids O(n^2) copying).
    this._pending = [];
    this._pendingLen = 0;
    this._needed = 4;
  }

  push(chunk) {
    let incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this._discard > 0) {
      const skip = Math.min(this._discard, incoming.length);
      this._discard -= skip;
      incoming = incoming.subarray(skip);
    }
    if (incoming.length > 0) {
      this._pending.push(incoming);
      this._pendingLen += incoming.length;
    }
    const messages = [];
    const errors = [];
    // An oversize header must be acted on immediately so its body is skipped, not buffered.
    if (this._buffer.length + this._pendingLen < this._needed) return messages;
    if (this._pending.length > 0) {
      this._buffer =
        this._buffer.length === 0 && this._pending.length === 1
          ? this._pending[0]
          : Buffer.concat([this._buffer, ...this._pending], this._buffer.length + this._pendingLen);
      this._pending = [];
      this._pendingLen = 0;
    }
    this._needed = 4;

    while (this._buffer.length >= 4) {
      const msgLen = this._buffer.readUInt32LE(0);
      if (msgLen > this.maxBytes) {
        // Skip the whole oversize body so following messages stay in sync.
        const available = this._buffer.length - 4;
        const skip = Math.min(msgLen, available);
        this._discard = msgLen - skip;
        this._buffer = this._buffer.subarray(4 + skip);
        errors.push(new Error(`Incoming native message too large: ${msgLen} bytes (skipped)`));
        continue;
      }
      if (this._buffer.length < 4 + msgLen) {
        this._needed = 4 + msgLen;
        break;
      }

      const rawJson = this._buffer.subarray(4, 4 + msgLen).toString('utf8');
      this._buffer = this._buffer.subarray(4 + msgLen);
      try {
        messages.push(JSON.parse(rawJson));
      } catch (err) {
        errors.push(err);
      }
    }

    if (errors.length > 0) {
      const err = errors[0];
      err.messages = messages; // still deliver the valid ones
      throw err;
    }
    return messages;
  }
}

export function attachNativeStream(readable, writable, { onMessage, onError, onClose, maxBytes, maxSendBytes } = {}) {
  const decoder = new NativeMessageDecoder({ maxBytes });
  readable.on('data', (chunk) => {
    let msgs;
    try {
      msgs = decoder.push(chunk);
    } catch (err) {
      msgs = err.messages ?? [];
      onError?.(err);
    }
    for (const msg of msgs) {
      onMessage?.(msg);
    }
  });
  readable.on('error', (err) => onError?.(err));
  readable.on('end', () => onClose?.());
  readable.on('close', () => onClose?.());

  return {
    send(msg) {
      writable.write(encodeNativeMessage(msg, maxSendBytes ?? maxBytes));
    },
  };
}
