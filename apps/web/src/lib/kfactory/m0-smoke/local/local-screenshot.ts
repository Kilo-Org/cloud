import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(tag: string, payload: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length, 0);
  const tagBuffer = Buffer.from(tag, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tagBuffer, payload])), 0);
  return Buffer.concat([length, tagBuffer, payload, crc]);
}

function xwdToPng(xwdPath: string, pngPath: string): { width: number; height: number } {
  const data = readFileSync(xwdPath);
  const header = data.subarray(0, 100);
  const fields: number[] = [];
  for (let offset = 0; offset < 100; offset += 4) fields.push(header.readUInt32BE(offset));
  const headerSize = fields[0] ?? 100;
  const width = fields[4] ?? 0;
  const height = fields[5] ?? 0;
  const byteOrder = fields[7] ?? 0;
  const bytesPerLine = fields[12] ?? 0;
  const redMask = fields[14] ?? 0;
  const greenMask = fields[15] ?? 0;
  const blueMask = fields[16] ?? 0;
  const ncolors = fields[19] ?? 0;
  const position = headerSize + ncolors * 12;
  const pixels = data.subarray(position, position + bytesPerLine * height);
  const little = byteOrder === 0;
  function channel(value: number, mask: number): number {
    if (!mask) return 0;
    const shift = 31 - Math.clz32(mask & -mask);
    const max = mask >>> shift;
    const raw = (value & mask) >>> shift;
    return max ? Math.round((raw * 255) / max) : 0;
  }
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    const row = pixels.subarray(y * bytesPerLine, (y + 1) * bytesPerLine);
    const output = Buffer.alloc(1 + width * 3);
    output[0] = 0;
    for (let x = 0; x < width; x += 1) {
      const chunk = row.subarray(x * 4, x * 4 + 4);
      if (chunk.length < 4) continue;
      const value = little ? chunk.readUInt32LE(0) : chunk.readUInt32BE(0);
      output[1 + x * 3] = channel(value, redMask);
      output[1 + x * 3 + 1] = channel(value, greenMask);
      output[1 + x * 3 + 2] = channel(value, blueMask);
    }
    rows.push(output);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(rows), { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  writeFileSync(pngPath, png);
  return { width, height };
}

export async function captureXtermWindowPng(options: {
  title: string;
  outputPath: string;
  pauseMs?: number;
}): Promise<{ width: number; height: number; outputPath: string }> {
  if (!process.env.DISPLAY) throw new Error('DISPLAY is not set for X11 screenshot capture');
  await new Promise(resolve => setTimeout(resolve, options.pauseMs ?? 250));
  const tree = execFileSync('xwininfo', ['-root', '-tree'], {
    encoding: 'utf8',
    env: process.env,
  });
  const match = tree
    .split('\n')
    .map(line => line.trim())
    .find(line => line.includes(`"${options.title}"`));
  if (!match) throw new Error(`X11 window titled "${options.title}" was not found`);
  const windowId = match.split(/\s+/)[0] ?? '';
  if (!windowId.startsWith('0x')) throw new Error('Unable to parse the X11 window id');
  const xwdPath = `${options.outputPath}.xwd`;
  mkdirSync(path.dirname(options.outputPath), { recursive: true });
  try {
    execFileSync('/opt/X11/bin/xwd', ['-id', windowId, '-out', xwdPath], {
      env: process.env,
      stdio: 'ignore',
    });
    const size = xwdToPng(xwdPath, options.outputPath);
    return { ...size, outputPath: options.outputPath };
  } finally {
    if (existsSync(xwdPath)) unlinkSync(xwdPath);
  }
}
