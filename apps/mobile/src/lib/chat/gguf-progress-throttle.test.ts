import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CATALOG, harness, taskAt } from './gguf-downloads.test-helpers';
import { type GgufDownloadedFile, type GgufStorage } from './gguf-records';
import { createProgressReporter, PROGRESS_THROTTLE_MS } from './gguf-transfer-progress';
import { type GgufActiveDownload } from './gguf-transfers';

function storageWithFreeBytes(freeBytes: () => number): GgufStorage {
  return {
    freeBytes,
    list: () => [],
    size: () => 0,
    sha256: () => Promise.resolve('a'.repeat(64)),
    remove: () => undefined,
    move: () => undefined,
    path: name => `/models/${name}`,
    readIndex: () => null,
    writeIndex: () => undefined,
    createDownload: () => {
      throw new Error('unused in this test');
    },
  };
}

function activeDownload(overrides: Partial<GgufActiveDownload> = {}): GgufActiveDownload {
  const pending = () => new Promise<GgufDownloadedFile | null>(() => undefined);
  return {
    fileId: 'model',
    name: 'Model',
    transfers: [
      {
        url: 'https://example.com/model.gguf',
        name: 'model.gguf',
        part: 'model.gguf.part',
        expected: 1000,
        sha256: undefined,
      },
    ],
    step: 0,
    done: 0,
    phase: 'downloading',
    written: 0,
    total: 1000,
    stop: undefined,
    resuming: false,
    pausing: false,
    restarted: false,
    attempts: 1,
    task: {
      downloadAsync: pending,
      resumeAsync: pending,
      pause: vi.fn<() => void>(),
      cancel: vi.fn<() => void>(),
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GGUF transfer progress throttling', () => {
  it('publishes the first tick immediately and coalesces a burst into one trailing update', () => {
    const current = activeDownload();
    const publish = vi.fn<() => void>();
    const report = createProgressReporter({
      storage: storageWithFreeBytes(vi.fn(() => 8_000_000_000)),
      activeDownload: () => current,
      publish,
    });
    const progress = report(() => current);

    progress({ bytesWritten: 100, totalBytes: 1000 });
    progress({ bytesWritten: 200, totalBytes: 1000 });
    progress({ bytesWritten: 300, totalBytes: 1000 });

    expect(publish).toHaveBeenCalledTimes(1);
    expect(current.written).toBe(300);

    vi.advanceTimersByTime(PROGRESS_THROTTLE_MS);
    expect(publish).toHaveBeenCalledTimes(2);

    // The trailing publish opened a fresh interval, so a report at the same
    // timestamp waits for the next window instead of publishing immediately.
    progress({ bytesWritten: 400, totalBytes: 1000 });
    expect(publish).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(PROGRESS_THROTTLE_MS);
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it('cancels a pending trailing progress publish when the reporter is cancelled', () => {
    const current = activeDownload();
    const publish = vi.fn<() => void>();
    const report = createProgressReporter({
      storage: storageWithFreeBytes(vi.fn(() => 8_000_000_000)),
      activeDownload: () => current,
      publish,
    });
    const progress = report(() => current);

    progress({ bytesWritten: 100, totalBytes: 1000 });
    progress({ bytesWritten: 200, totalBytes: 1000 });
    report.cancel();
    vi.advanceTimersByTime(PROGRESS_THROTTLE_MS * 5);

    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('publishes a first stated length immediately even inside a throttle window', () => {
    const current = activeDownload({
      transfers: [
        {
          url: 'https://example.com/link.gguf',
          name: 'link.gguf',
          part: 'link.gguf.part',
          expected: undefined,
          sha256: undefined,
        },
      ],
      total: 0,
    });
    const publish = vi.fn<() => void>();
    const report = createProgressReporter({
      storage: storageWithFreeBytes(vi.fn(() => 8_000_000_000)),
      activeDownload: () => current,
      publish,
    });
    const progress = report(() => current);

    progress({ bytesWritten: 40, totalBytes: 0 });
    expect(publish).toHaveBeenCalledTimes(1);
    progress({ bytesWritten: 80, totalBytes: 1000 });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(current.total).toBe(1000);
  });

  it('checks free space only when an unstated transfer first learns its total length', () => {
    const catalogFree = vi.fn(() => 8_000_000_000);
    const catalog = activeDownload();
    createProgressReporter({
      storage: storageWithFreeBytes(catalogFree),
      activeDownload: () => catalog,
      publish: vi.fn<() => void>(),
    })(() => catalog)({ bytesWritten: 100, totalBytes: 1000 });
    expect(catalogFree).not.toHaveBeenCalled();

    const linkFree = vi.fn(() => 8_000_000_000);
    const link = activeDownload({
      transfers: [
        {
          url: 'https://example.com/link.gguf',
          name: 'link.gguf',
          part: 'link.gguf.part',
          expected: undefined,
          sha256: undefined,
        },
      ],
      total: 0,
    });
    const progress = createProgressReporter({
      storage: storageWithFreeBytes(linkFree),
      activeDownload: () => link,
      publish: vi.fn<() => void>(),
    })(() => link);
    progress({ bytesWritten: 0, totalBytes: 0 });
    expect(linkFree).not.toHaveBeenCalled();
    progress({ bytesWritten: 10, totalBytes: 1000 });
    expect(linkFree).toHaveBeenCalledTimes(1);
    progress({ bytesWritten: 20, totalBytes: 1000 });
    expect(linkFree).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending progress publish when the store publishes a lifecycle change', () => {
    const h = harness();
    h.store.start(CATALOG);
    const listener = vi.fn<() => void>();
    h.store.subscribe(listener);
    const task = taskAt(h.tasks, 0);

    task.progress({ bytesWritten: 100, totalBytes: 1000 });
    task.progress({ bytesWritten: 200, totalBytes: 1000 });
    expect(listener).toHaveBeenCalledTimes(1);

    h.store.pause('small');
    expect(listener).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(PROGRESS_THROTTLE_MS * 5);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
