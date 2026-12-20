jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@/lib/user', () => ({ findUserByEmailCaseInsensitive: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  organizationActionTarget: jest.fn(),
  userActionTarget: jest.fn(),
}));

import { formatExportPayload, streamBatchedZipExport } from './log-export';

type Row = { id: string; created_at: string };

const row = (id: string): Row => ({ id, created_at: '2026-01-01T00:00:00.000Z' });

async function drain(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  try {
    while (!(await reader.read()).done) {
      // Consume the ZIP so stream errors propagate and the archive can finish.
    }
  } finally {
    reader.releaseLock();
  }
}

describe('formatExportPayload', () => {
  it('parses a JSON string payload only once and classifies it as JSON', () => {
    const parse = jest.spyOn(JSON, 'parse');
    try {
      expect(formatExportPayload('{"a":1}')).toEqual({
        content: '{\n  "a": 1\n}',
        isJson: true,
      });
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  it('keeps the formatting and classification of the previous pair of helpers', () => {
    expect(formatExportPayload('not json')).toEqual({ content: 'not json', isJson: false });
    expect(formatExportPayload(null)).toEqual({ content: '', isJson: false });
    expect(formatExportPayload(undefined)).toEqual({ content: '', isJson: false });
    expect(formatExportPayload({ a: 1 })).toEqual({
      content: '{\n  "a": 1\n}',
      isJson: true,
    });
    expect(formatExportPayload(42)).toEqual({ content: '42', isJson: false });
    expect(formatExportPayload(true)).toEqual({ content: 'true', isJson: false });
  });
});

describe('streamBatchedZipExport', () => {
  it('overlaps the next batch fetch with writing the current batch', async () => {
    const events: string[] = [];
    let nextFetchStartedDuringWrite: boolean | undefined;
    let inFlight = 0;
    let maxInFlight = 0;

    const stream = streamBatchedZipExport<Row>({
      startedAt: Date.now(),
      maxDurationSeconds: 1800,
      order: 'creation time',
      firstBatch: [row('1')],
      fetchBatch: async after => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          events.push(`fetch:${after?.id ?? 'null'}`);
          await Promise.resolve();
          return after?.id === '1' ? [row('2')] : [];
        } finally {
          inFlight -= 1;
        }
      },
      remainingRows: async () => 0,
      writeRows: async rows => {
        for (const current of rows) {
          events.push(`write:${current.id}`);
          if (current.id === '1') {
            nextFetchStartedDuringWrite = events.includes('fetch:1');
          }
        }
      },
    });

    await drain(stream);

    expect(nextFetchStartedDuringWrite).toBe(true);
    expect(maxInFlight).toBeLessThanOrEqual(1);
    expect(events).toEqual(['fetch:1', 'write:1', 'fetch:2', 'write:2']);
  });

  it('executes a lazy thenable fetchBatch once per batch', async () => {
    const executions: string[] = [];
    const lazyBatch = (after: Row | null, result: Row[]): PromiseLike<Row[]> => ({
      then<TResult1 = Row[], TResult2 = never>(
        onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): PromiseLike<TResult1 | TResult2> {
        executions.push(after?.id ?? 'null');
        return Promise.resolve(result).then(onfulfilled, onrejected);
      },
    });

    const stream = streamBatchedZipExport<Row>({
      startedAt: Date.now(),
      maxDurationSeconds: 1800,
      order: 'creation time',
      firstBatch: [row('1')],
      fetchBatch: after => lazyBatch(after, after?.id === '1' ? [row('2')] : []),
      remainingRows: async () => 0,
      writeRows: async () => {},
    });

    await drain(stream);

    expect(executions).toEqual(['1', '2']);
  });

  it('does not prefetch when already past the time budget', async () => {
    const fetchBatch = jest.fn(async (_after: Row | null): Promise<Row[]> => []);
    let remainingAfter: string | null = null;

    const stream = streamBatchedZipExport<Row>({
      startedAt: 0,
      maxDurationSeconds: 120,
      order: 'creation time',
      firstBatch: [row('1')],
      fetchBatch,
      remainingRows: async after => {
        remainingAfter = after.id;
        return 'some';
      },
      writeRows: async () => {},
    });

    await drain(stream);

    expect(fetchBatch).not.toHaveBeenCalled();
    expect(remainingAfter).toBe('1');
  });

  it('abandons a prefetched batch at the budget and observes its rejection', async () => {
    let now = 1000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    let rejectPrefetch: (error: Error) => void = () => {};
    const prefetch = new Promise<Row[]>((_, reject) => {
      rejectPrefetch = reject;
    });
    const fetchBatch = jest.fn(() => prefetch);
    const written: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const stream = streamBatchedZipExport<Row>({
        startedAt: 0,
        maxDurationSeconds: 120,
        order: 'creation time',
        firstBatch: [row('1')],
        fetchBatch,
        remainingRows: async () => 'some',
        writeRows: async rows => {
          for (const current of rows) written.push(current.id);
          // Cross the 60-second budget while the current batch is being written.
          now = 61_000;
        },
      });

      await drain(stream);
      expect(fetchBatch).toHaveBeenCalledTimes(1);
      expect(written).toEqual(['1']);

      rejectPrefetch(new Error('late prefetch failure'));
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandled);
      nowSpy.mockRestore();
    }

    expect(unhandled).toEqual([]);
  });

  it('propagates fetchBatch failures when the stream is consumed', async () => {
    const failure = new Error('database unavailable');
    const stream = streamBatchedZipExport<Row>({
      startedAt: Date.now(),
      maxDurationSeconds: 1800,
      order: 'creation time',
      firstBatch: [row('1')],
      fetchBatch: async () => {
        throw failure;
      },
      remainingRows: async () => 0,
      writeRows: async () => {},
    });

    await expect(drain(stream)).rejects.toThrow('database unavailable');
  });
});
