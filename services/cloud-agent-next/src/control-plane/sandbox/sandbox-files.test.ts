import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import {
  SANDBOX_FILE_CHUNK_BYTES,
  type ControlPlaneSandboxFileWriteChunkFrame,
} from '../../shared/control-plane-protocol.js';
import { SandboxFileTransfers, type SandboxFileTransferPorts } from './sandbox-files.js';

type ReadOptions = {
  /** Pre-encoded base64 frames; bypasses test-side encoding under a work-count spy. */
  encodedFrames?: string[];
  size?: number;
};

function createTransfer(
  read: Uint8Array | ReadOptions = new Uint8Array(),
  overrides: Partial<SandboxFileTransferPorts> = {}
) {
  let options: ReadOptions;
  if (read instanceof Uint8Array) {
    options = {
      encodedFrames: splitChunks(read).map(chunk => Buffer.from(chunk).toString('base64')),
      size: read.byteLength,
    };
  } else {
    options = read;
  }
  const sent: ControlPlaneSandboxFileWriteChunkFrame[] = [];
  let writtenSize = 0;
  const ports: SandboxFileTransferPorts = {
    ...overrides,
    send: frame => {
      sent.push(frame);
      return overrides.send?.(frame) ?? true;
    },
    request: async frame => {
      if (frame.type === 'sandbox.file.op') {
        const frames = options.encodedFrames ?? [];
        let seq = 0;
        for (const data of frames) {
          transfer.acceptData({
            type: 'sandbox.file.data',
            requestId: frame.requestId,
            seq,
            data,
          });
          seq += 1;
        }
        return { ok: true, result: { size: options.size ?? 0 } };
      }
      if (frame.type === 'sandbox.file.write.begin') {
        writtenSize = frame.size;
        return { ok: true, result: {} };
      }
      if (frame.type === 'sandbox.file.write.end') {
        return { ok: true, result: { size: writtenSize } };
      }
      return {
        ok: false,
        error: { code: 'unexpected', message: 'Unexpected frame', retryable: false },
      };
    },
  };
  const transfer = new SandboxFileTransfers(ports);
  return { transfer, sent };
}

function splitChunks(content: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < content.byteLength; offset += SANDBOX_FILE_CHUNK_BYTES) {
    chunks.push(content.subarray(offset, offset + SANDBOX_FILE_CHUNK_BYTES));
  }
  return chunks;
}

function decodeSent(sent: readonly ControlPlaneSandboxFileWriteChunkFrame[]): Uint8Array {
  const parts = sent.map(frame => Buffer.from(frame.data, 'base64'));
  return new Uint8Array(Buffer.concat(parts));
}

describe('SandboxFileTransfers base64', () => {
  it('round-trips all padding boundaries and all byte values', async () => {
    const allBytes = Uint8Array.from({ length: 256 }, (_, index) => index);
    for (const content of [
      new Uint8Array(),
      Uint8Array.of(0),
      Uint8Array.of(0, 255),
      Uint8Array.of(1, 2, 3),
      Uint8Array.of(255, 0, 128, 64),
      allBytes,
    ]) {
      const writer = createTransfer();
      const written = await writer.transfer.writeFile('/file', content);
      expect(written).toEqual({ ok: true, value: { size: content.byteLength } });
      expect(decodeSent(writer.sent)).toEqual(content);

      const reader = createTransfer(content);
      const read = await reader.transfer.readFile('/file');
      expect(read.ok).toBe(true);
      if (!read.ok) throw new Error('expected read');
      expect(read.value).toBeInstanceOf(Uint8Array);
      expect(read.value.buffer).toBeInstanceOf(ArrayBuffer);
      expect(read.value.byteOffset).toBe(0);
      expect(read.value).toEqual(content);
    }
  });

  it('encodes subarray views without leaking surrounding bytes', async () => {
    const backing = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const view = backing.subarray(5, 14);
    const writer = createTransfer();
    const written = await writer.transfer.writeFile('/file', view);
    expect(written).toEqual({ ok: true, value: { size: view.byteLength } });
    expect(writer.sent).toHaveLength(1);
    expect(writer.sent[0]?.data).toBe(Buffer.from(view).toString('base64'));
    expect(decodeSent(writer.sent)).toEqual(view);
  });

  it('round-trips multi-chunk payloads', async () => {
    const content = Uint8Array.from(
      { length: SANDBOX_FILE_CHUNK_BYTES * 2 + 517 },
      (_, index) => (index * 31) & 0xff
    );
    const writer = createTransfer();
    const written = await writer.transfer.writeFile('/big', content);
    expect(written).toEqual({ ok: true, value: { size: content.byteLength } });
    expect(writer.sent).toHaveLength(3);
    expect(decodeSent(writer.sent)).toEqual(content);

    const reader = createTransfer(content);
    const read = await reader.transfer.readFile('/big');
    if (!read.ok) throw new Error('expected read');
    expect(read.value).toEqual(content);
  });

  it.each(['AAAA=AAA', 'AA!A', 'A A', '====A', 'A\n=='])(
    'rejects malformed base64 %j',
    async data => {
      const { transfer } = createTransfer({ encodedFrames: [data], size: 0 });
      await expect(transfer.readFile('/file')).rejects.toThrow('Invalid base64');
    }
  );

  it('reports a read size mismatch as protocol_error', async () => {
    const { transfer } = createTransfer({ encodedFrames: ['AA=='], size: 2 });
    const result = await transfer.readFile('/file');
    expect(result).toEqual({
      ok: false,
      error: { code: 'protocol_error', message: 'File read size mismatch', retryable: false },
    });
  });

  it('admits a multi-chunk upload once before sending its chunks', async () => {
    const content = Uint8Array.from(
      { length: SANDBOX_FILE_CHUNK_BYTES * 2 + 17 },
      (_, index) => index & 0xff
    );
    const admitWrite = vi.fn(() => true);
    const writer = createTransfer(new Uint8Array(), { admitWrite });
    const written = await writer.transfer.writeFile('/big', content);
    expect(written).toEqual({ ok: true, value: { size: content.byteLength } });
    expect(admitWrite).toHaveBeenCalledTimes(1);
    expect(writer.sent).toHaveLength(3);
  });

  it('sends no chunks when upload admission fails', async () => {
    const content = Uint8Array.from(
      { length: SANDBOX_FILE_CHUNK_BYTES * 2 + 17 },
      (_, index) => index & 0xff
    );
    const admitWrite = vi.fn(() => false);
    const writer = createTransfer(new Uint8Array(), { admitWrite });
    const written = await writer.transfer.writeFile('/big', content);
    expect(written).toEqual({
      ok: false,
      error: { code: 'not_ready', message: 'The sandbox disconnected', retryable: true },
    });
    expect(admitWrite).toHaveBeenCalledTimes(1);
    expect(writer.sent).toHaveLength(0);
  });

  it('retains zero-byte write validation without an early admission refusal', async () => {
    const admitWrite = vi.fn(() => false);
    const writer = createTransfer(new Uint8Array(), { admitWrite });
    const written = await writer.transfer.writeFile('/empty', new Uint8Array());
    expect(written).toEqual({ ok: true, value: { size: 0 } });
    expect(admitWrite).not.toHaveBeenCalled();
  });

  it('performs no per-character indexOf scans while encoding or decoding', async () => {
    const content = Uint8Array.from(
      { length: SANDBOX_FILE_CHUNK_BYTES * 2 },
      (_, index) => index & 0xff
    );
    const encodedFrames = splitChunks(content).map(chunk => Buffer.from(chunk).toString('base64'));
    const reader = createTransfer({ encodedFrames, size: content.byteLength });
    const writer = createTransfer();
    const indexOf = vi.spyOn(String.prototype, 'indexOf');
    let readOk = false;
    let writtenOk = false;
    try {
      const read = await reader.transfer.readFile('/file');
      readOk = read.ok;
      const written = await writer.transfer.writeFile('/file', content);
      writtenOk = written.ok;
    } finally {
      indexOf.mockRestore();
    }
    expect(readOk).toBe(true);
    expect(writtenOk).toBe(true);
    expect(indexOf).not.toHaveBeenCalled();
  });
});
