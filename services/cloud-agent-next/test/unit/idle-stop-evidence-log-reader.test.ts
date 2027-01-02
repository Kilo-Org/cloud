import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  open: mocks.open,
}));

import { readWorkerLogSnapshot } from '../e2e/idle-stop-evidence.js';

type MockHandle = {
  stat: ReturnType<typeof vi.fn>;
  read: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

function createHandle(overrides: Partial<MockHandle> & { size?: number } = {}): MockHandle {
  const { size = 0, ...methods } = overrides;
  return {
    stat: vi.fn(async () => ({ size })),
    read: vi.fn(async () => ({ bytesRead: 0 })),
    close: vi.fn(async () => undefined),
    ...methods,
  };
}

function errorWithCode(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

describe('readWorkerLogSnapshot log reader', () => {
  beforeEach(() => {
    mocks.open.mockReset();
  });

  it('treats a missing log as an empty read', async () => {
    mocks.open.mockRejectedValue(errorWithCode('missing log', 'ENOENT'));

    await expect(readWorkerLogSnapshot({ fromByte: 0, match: () => true })).resolves.toEqual([]);
  });

  it('returns matches collected so far when the log disappears mid-read', async () => {
    const record = JSON.stringify({ diagnosticEvent: 'native_stop', allocationId: 'alloc-1' });
    const bytes = Buffer.from(record, 'utf8');
    const handle = createHandle({
      size: bytes.length + 10,
      read: vi.fn(async (buffer: Buffer) => {
        buffer.write(record, 0, 'utf8');
        return { bytesRead: bytes.length };
      }),
    });
    mocks.open
      .mockResolvedValueOnce(handle)
      .mockRejectedValueOnce(errorWithCode('missing log', 'ENOENT'));

    await expect(
      readWorkerLogSnapshot({ fromByte: 0, match: value => value.allocationId === 'alloc-1' })
    ).resolves.toEqual([{ diagnosticEvent: 'native_stop', allocationId: 'alloc-1' }]);
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('propagates non-ENOENT errors when opening the log', async () => {
    const error = errorWithCode('permission denied', 'EACCES');
    mocks.open.mockRejectedValue(error);

    await expect(readWorkerLogSnapshot({ fromByte: 0, match: () => true })).rejects.toBe(error);
  });

  it('propagates stat errors and still closes the handle', async () => {
    const error = errorWithCode('io failure', 'EIO');
    const handle = createHandle({
      stat: vi.fn(async () => {
        throw error;
      }),
    });
    mocks.open.mockResolvedValue(handle);

    await expect(readWorkerLogSnapshot({ fromByte: 0, match: () => true })).rejects.toBe(error);
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('propagates read errors and still closes the handle', async () => {
    const error = errorWithCode('io failure', 'EIO');
    const handle = createHandle({
      size: 10,
      read: vi.fn(async () => {
        throw error;
      }),
    });
    mocks.open.mockResolvedValue(handle);

    await expect(readWorkerLogSnapshot({ fromByte: 0, match: () => true })).rejects.toBe(error);
    expect(handle.close).toHaveBeenCalledTimes(1);
  });
});
