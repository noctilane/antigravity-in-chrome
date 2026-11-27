import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes an 8-bit RGB or RGBA PNG Buffer into { width, height, rgba: Uint8Array }.
 */
export function decodePngToRgba(pngBuffer) {
  const buf = Buffer.isBuffer(pngBuffer) ? pngBuffer : Buffer.from(pngBuffer);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (!width || !height || bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType})`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const unfiltered = new Uint8Array(height * stride);

  for (let y = 0; y < height; y++) {
    const filterType = raw[y * (stride + 1)];
    const srcStart = y * (stride + 1) + 1;
    const dstStart = y * stride;
    const prevStart = (y - 1) * stride;

    for (let i = 0; i < stride; i++) {
      const xByte = raw[srcStart + i];
      const left = i >= bpp ? unfiltered[dstStart + i - bpp] : 0;
      const up = y > 0 ? unfiltered[prevStart + i] : 0;
      const upLeft = y > 0 && i >= bpp ? unfiltered[prevStart + i - bpp] : 0;

      let val = xByte;
      if (filterType === 1) val = (xByte + left) & 0xff;
      else if (filterType === 2) val = (xByte + up) & 0xff;
      else if (filterType === 3) val = (xByte + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) val = (xByte + paethPredictor(left, up, upLeft)) & 0xff;
      unfiltered[dstStart + i] = val;
    }
  }

  if (bpp === 4) {
    return { width, height, rgba: unfiltered };
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0, src = 0, dst = 0; p < width * height; p++, src += 3, dst += 4) {
    rgba[dst] = unfiltered[src];
    rgba[dst + 1] = unfiltered[src + 1];
    rgba[dst + 2] = unfiltered[src + 2];
    rgba[dst + 3] = 255;
  }
  return { width, height, rgba };
}

function buildRgb332Palette() {
  const palette = Buffer.allocUnsafe(256 * 3);
  for (let idx = 0; idx < 256; idx++) {
    const r = (idx >> 5) & 0x07;
    const g = (idx >> 2) & 0x07;
    const b = idx & 0x03;
    palette[idx * 3] = Math.round((r * 255) / 7);
    palette[idx * 3 + 1] = Math.round((g * 255) / 7);
    palette[idx * 3 + 2] = Math.round((b * 255) / 3);
  }
  return palette;
}

function quantizeAndScaleFrame(frame, targetWidth, targetHeight) {
  const { width, height, rgba } = frame;
  const indices = new Uint8Array(targetWidth * targetHeight);
  for (let y = 0; y < targetHeight; y++) {
    const srcY = Math.min(height - 1, Math.floor((y * height) / targetHeight));
    for (let x = 0; x < targetWidth; x++) {
      const srcX = Math.min(width - 1, Math.floor((x * width) / targetWidth));
      const offset = (srcY * width + srcX) * 4;
      const a = rgba[offset + 3];
      const r = a < 128 ? 15 : rgba[offset];
      const g = a < 128 ? 23 : rgba[offset + 1];
      const b = a < 128 ? 42 : rgba[offset + 2];
      indices[y * targetWidth + x] = ((r >> 5) << 5) | ((g >> 5) << 2) | (b >> 6);
    }
  }
  return indices;
}

function lzwEncodeIndices(indices) {
  const minCodeSize = 8;
  const clearCode = 256;
  const endCode = 257;

  const bytes = [];
  let bitBuffer = 0;
  let bitCount = 0;

  const emitCode = (code, width) => {
    bitBuffer |= code << bitCount;
    bitCount += width;
    while (bitCount >= 8) {
      bytes.push(bitBuffer & 0xff);
      bitBuffer >>= 8;
      bitCount -= 8;
    }
  };

  let codeSize = minCodeSize + 1;
  let nextCode = 258;
  let dict = new Map();

  emitCode(clearCode, codeSize);
  if (indices.length === 0) {
    emitCode(endCode, codeSize);
  } else {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      const existing = dict.get(key);
      if (existing !== undefined) {
        prefix = existing;
      } else {
        emitCode(prefix, codeSize);
        if (nextCode < 4096) {
          dict.set(key, nextCode++);
          if (nextCode > 1 << codeSize && codeSize < 12) {
            codeSize++;
          }
        } else {
          emitCode(clearCode, codeSize);
          dict = new Map();
          codeSize = minCodeSize + 1;
          nextCode = 258;
        }
        prefix = k;
      }
    }
    emitCode(prefix, codeSize);
    emitCode(endCode, codeSize);
  }

  if (bitCount > 0) {
    bytes.push(bitBuffer & 0xff);
  }

  const subBlocks = [Buffer.from([minCodeSize])];
  for (let offset = 0; offset < bytes.length; offset += 255) {
    const slice = bytes.slice(offset, offset + 255);
    subBlocks.push(Buffer.from([slice.length, ...slice]));
  }
  subBlocks.push(Buffer.from([0x00]));
  return Buffer.concat(subBlocks);
}

/**
 * Encodes one or more RGBA frames ({ width, height, rgba, delayMs? }) into an animated GIF89a Buffer.
 */
export function encodeGif89a(frames, { maxWidth = 800, defaultDelayMs = 600, loop = 0 } = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('At least one frame is required to encode a GIF');
  }

  const first = frames[0];
  const scale = first.width > maxWidth ? maxWidth / first.width : 1;
  const outW = Math.max(1, Math.round(first.width * scale));
  const outH = Math.max(1, Math.round(first.height * scale));

  const chunks = [];
  // Header + Logical Screen Descriptor (Global Color Table flag=1, color res=7, size=7 => 256 colors)
  const header = Buffer.allocUnsafe(13);
  header.write('GIF89a', 0, 'ascii');
  header.writeUInt16LE(outW, 6);
  header.writeUInt16LE(outH, 8);
  header[10] = 0xf7;
  header[11] = 0x00;
  header[12] = 0x00;
  chunks.push(header, buildRgb332Palette());

  // Netscape 2.0 Application Extension for looping
  const netscape = Buffer.from([
    0x21, 0xff, 0x0b,
    0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
    0x03, 0x01, loop & 0xff, (loop >> 8) & 0xff, 0x00,
  ]);
  chunks.push(netscape);

  for (const frame of frames) {
    const delayCs = Math.max(2, Math.round((frame.delayMs ?? defaultDelayMs) / 10));
    const gce = Buffer.allocUnsafe(8);
    gce[0] = 0x21;
    gce[1] = 0xf9;
    gce[2] = 0x04;
    gce[3] = 0x00;
    gce.writeUInt16LE(delayCs, 4);
    gce[6] = 0x00;
    gce[7] = 0x00;

    const desc = Buffer.allocUnsafe(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(0, 1);
    desc.writeUInt16LE(0, 3);
    desc.writeUInt16LE(outW, 5);
    desc.writeUInt16LE(outH, 7);
    desc[9] = 0x00;

    const indices = quantizeAndScaleFrame(frame, outW, outH);
    chunks.push(gce, desc, lzwEncodeIndices(indices));
  }

  chunks.push(Buffer.from([0x3b]));
  return Buffer.concat(chunks);
}
