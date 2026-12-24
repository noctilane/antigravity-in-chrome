import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MAX_ENTRIES = 20;
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_TTL_MS = 30 * 60 * 1000;

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

function extForMimeType(mimeType) {
  switch (String(mimeType || '').toLowerCase()) {
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg';
    case 'image/webp':
      return '.webp';
    case 'image/gif':
      return '.gif';
    case 'image/png':
    default:
      return '.png';
  }
}

export class ImageCache {
  constructor({
    maxEntries = DEFAULT_MAX_ENTRIES,
    maxBytes = DEFAULT_MAX_BYTES,
    ttlMs = DEFAULT_TTL_MS,
    now = () => Date.now(),
    baseTempDir,
  } = {}) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this._now = now;
    this._baseTempDir = baseTempDir;
    this._entries = new Map();
    this._totalBytes = 0;
    this._tempDir = null;
  }

  get size() {
    this._evictExpired();
    return this._entries.size;
  }

  get totalBytes() {
    this._evictExpired();
    return this._totalBytes;
  }

  _isExpired(entry, nowMs = this._now()) {
    return this.ttlMs > 0 && nowMs - entry.createdAt >= this.ttlMs;
  }

  _unlinkTempFile(tempFilePath) {
    if (!tempFilePath) return;
    try {
      fs.unlinkSync(tempFilePath);
    } catch {
      // best-effort cleanup
    }
  }

  _deleteEntry(imageId, entry) {
    if (!entry) return;
    this._entries.delete(imageId);
    this._totalBytes = Math.max(0, this._totalBytes - entry.bytes);
    if (entry.tempFilePath) {
      this._unlinkTempFile(entry.tempFilePath);
      entry.tempFilePath = null;
    }
  }

  _evictExpired(nowMs = this._now()) {
    for (const [id, entry] of this._entries) {
      if (this._isExpired(entry, nowMs)) {
        this._deleteEntry(id, entry);
      }
    }
  }

  _evictOverflow() {
    while (
      this._entries.size > 0 &&
      (this._entries.size > this.maxEntries || this._totalBytes > this.maxBytes)
    ) {
      const oldestKey = this._entries.keys().next().value;
      const oldestEntry = this._entries.get(oldestKey);
      this._deleteEntry(oldestKey, oldestEntry);
    }
  }

  _ensureTempDir() {
    if (this._tempDir && fs.existsSync(this._tempDir)) {
      return this._tempDir;
    }
    const pluginDataDir = process.env.PLUGIN_DATA?.trim();
    const base = this._baseTempDir || (pluginDataDir ? path.join(pluginDataDir, 'image-cache') : os.tmpdir());
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(path.join(base, 'agy-img-cache-'));
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore on filesystems without POSIX modes
    }
    this._tempDir = dir;
    return dir;
  }

  set(buffer, { mimeType = 'image/png', fileName } = {}) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (buf.length > this.maxBytes) {
      return null;
    }
    const nowMs = this._now();
    this._evictExpired(nowMs);

    const imageId = `img_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const ext = extForMimeType(mimeType);
    const resolvedFileName = fileName && String(fileName).trim() ? String(fileName).trim() : `${imageId}${ext}`;

    const entry = {
      imageId,
      buffer: buf,
      mimeType: mimeType || 'image/png',
      fileName: resolvedFileName,
      bytes: buf.length,
      createdAt: nowMs,
      tempFilePath: null,
    };

    this._entries.set(imageId, entry);
    this._totalBytes += entry.bytes;
    this._evictOverflow();

    return imageId;
  }

  _getLiveEntry(imageId) {
    if (typeof imageId !== 'string' || !imageId) return null;
    const entry = this._entries.get(imageId);
    if (!entry) return null;
    if (this._isExpired(entry)) {
      this._deleteEntry(imageId, entry);
      return null;
    }
    // Refresh LRU order
    this._entries.delete(imageId);
    this._entries.set(imageId, entry);
    return entry;
  }

  get(imageId) {
    const entry = this._getLiveEntry(imageId);
    if (!entry) return null;
    return {
      imageId: entry.imageId,
      buffer: entry.buffer,
      mimeType: entry.mimeType,
      fileName: entry.fileName,
      bytes: entry.bytes,
      createdAt: entry.createdAt,
    };
  }

  materializeTempFile(imageId) {
    const entry = this._getLiveEntry(imageId);
    if (!entry) {
      throw new Error(`Screenshot imageId not found or expired: ${imageId}`);
    }
    if (entry.tempFilePath && fs.existsSync(entry.tempFilePath)) {
      return entry.tempFilePath;
    }
    const dir = this._ensureTempDir();
    const ext = extForMimeType(entry.mimeType);
    const tempPath = path.join(dir, `${entry.imageId}${ext}`);
    // The name is new inside this process's private temp directory, so the file must not exist
    // yet. O_EXCL refuses anything already at the path (a planted link included) on platforms
    // where O_NOFOLLOW is unavailable; a leftover from a failed write is removed, never followed.
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
    let fd;
    try {
      fd = fs.openSync(tempPath, flags, 0o600);
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      fs.unlinkSync(tempPath);
      fd = fs.openSync(tempPath, flags, 0o600);
    }
    try {
      fs.writeFileSync(fd, entry.buffer);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(tempPath, 0o600);
    } catch {
      // ignore on filesystems without POSIX modes
    }
    entry.tempFilePath = tempPath;
    return tempPath;
  }

  clear() {
    for (const [id, entry] of this._entries) {
      this._deleteEntry(id, entry);
    }
    this._entries.clear();
    this._totalBytes = 0;
    if (this._tempDir) {
      try {
        fs.rmSync(this._tempDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
      this._tempDir = null;
    }
  }
}
