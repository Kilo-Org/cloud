jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@/lib/user', () => ({ findUserByEmailCaseInsensitive: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  organizationActionTarget: jest.fn(),
  userActionTarget: jest.fn(),
}));
jest.mock('archiver', () => {
  const actual = jest.requireActual('archiver') as {
    ZipArchive: new (options?: { zlib?: { level?: number } }) => unknown;
  };
  const hooks: {
    createArchive?: () => unknown;
    onArchive?: (archive: unknown) => void;
    onCreate?: (options: unknown) => void;
  } = {};
  class ZipArchive {
    constructor(...args: ConstructorParameters<typeof actual.ZipArchive>) {
      hooks.onCreate?.(args[0]);
      const archive = hooks.createArchive ? hooks.createArchive() : new actual.ZipArchive(...args);
      hooks.onArchive?.(archive);
      return archive as unknown as ZipArchive;
    }
  }
  return { __esModule: true, ZipArchive: Object.assign(ZipArchive, { hooks }) };
});

import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { ZipArchive } from 'archiver';
import { and } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { api_request_log_2, microdollar_usage } from '@kilocode/db/schema';
import {
  buildLogExportFilterConditions,
  formatExportPayload,
  keysetAfterCondition,
  streamBatchedZipExport,
  type LogExportFilters,
} from './log-export';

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

const dialect = new PgDialect();

describe('buildLogExportFilterConditions', () => {
  const start = new Date('2026-08-01T00:00:00.000Z');
  const end = new Date('2026-08-02T00:00:00.000Z');
  const filters: Pick<LogExportFilters, 'userId' | 'organizationId' | 'start' | 'end'> = {
    userId: 'user-1',
    organizationId: '00000000-0000-4000-8000-000000000001',
    start,
    end,
  };

  it('builds the shared predicates for the text organization column', () => {
    const query = dialect.sqlToQuery(
      and(
        ...buildLogExportFilterConditions(filters, {
          kiloUserId: api_request_log_2.kilo_user_id,
          organizationId: api_request_log_2.organization_id,
          createdAt: api_request_log_2.created_at,
        })
      )!
    );

    expect(query.sql).toBe(
      '("api_request_log_2"."kilo_user_id" = $1 and "api_request_log_2"."organization_id" = $2 and "api_request_log_2"."created_at" >= $3 and "api_request_log_2"."created_at" <= $4)'
    );
    expect(query.params).toEqual([
      'user-1',
      '00000000-0000-4000-8000-000000000001',
      '2026-08-01T00:00:00.000Z',
      '2026-08-02T00:00:00.000Z',
    ]);
  });

  it('builds the same predicates for the uuid organization column', () => {
    const query = dialect.sqlToQuery(
      and(
        ...buildLogExportFilterConditions(filters, {
          kiloUserId: microdollar_usage.kilo_user_id,
          organizationId: microdollar_usage.organization_id,
          createdAt: microdollar_usage.created_at,
        })
      )!
    );

    expect(query.sql).toBe(
      '("microdollar_usage"."kilo_user_id" = $1 and "microdollar_usage"."organization_id" = $2 and "microdollar_usage"."created_at" >= $3 and "microdollar_usage"."created_at" <= $4)'
    );
    expect(query.params).toEqual([
      'user-1',
      '00000000-0000-4000-8000-000000000001',
      '2026-08-01T00:00:00.000Z',
      '2026-08-02T00:00:00.000Z',
    ]);
  });

  it('omits filters that were not requested', () => {
    expect(
      buildLogExportFilterConditions(
        { userId: null, organizationId: null, start: null, end: null },
        {
          kiloUserId: api_request_log_2.kilo_user_id,
          organizationId: api_request_log_2.organization_id,
          createdAt: api_request_log_2.created_at,
        }
      )
    ).toEqual([]);
  });
});

describe('keysetAfterCondition', () => {
  it('orders rows after the cursor by created_at then id', () => {
    const query = dialect.sqlToQuery(
      keysetAfterCondition(
        {
          id: api_request_log_2.id,
          createdAt: api_request_log_2.created_at,
        },
        { id: 'row-id', created_at: '2026-01-01T00:00:00.000Z' }
      )!
    );

    expect(query.sql).toBe(
      '("api_request_log_2"."created_at" >= $1 and ("api_request_log_2"."created_at" > $2 or "api_request_log_2"."id" > $3))'
    );
    expect(query.params).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      'row-id',
    ]);
  });
});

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
  it('constructs the zip archive with compression level 6', async () => {
    const hooks = (ZipArchive as unknown as { hooks: { onCreate?: (options: unknown) => void } })
      .hooks;
    const receivedOptions: unknown[] = [];
    hooks.onCreate = options => receivedOptions.push(options);

    try {
      const stream = streamBatchedZipExport<Row>({
        startedAt: Date.now(),
        maxDurationSeconds: 1800,
        order: 'creation time',
        firstBatch: [row('1')],
        fetchBatch: async () => [],
        remainingRows: async () => 0,
        writeRows: async () => {},
      });

      await drain(stream);
    } finally {
      delete hooks.onCreate;
    }

    expect(receivedOptions).toEqual([{ zlib: { level: 6 } }]);
  });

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

  it('resolves flush when buffered entry data reaches a flowing consumer', async () => {
    const archive = Object.assign(new Readable({ read() {} }), {
      append: () => {},
      finalize(this: Readable) {
        this.push(null);
      },
    });
    const hooks = (ZipArchive as unknown as { hooks: { createArchive?: () => unknown } }).hooks;
    hooks.createArchive = () => archive;

    try {
      let flushed = false;
      const stream = streamBatchedZipExport<Row>({
        startedAt: Date.now(),
        maxDurationSeconds: 1800,
        order: 'creation time',
        firstBatch: [row('1')],
        fetchBatch: async () => [],
        remainingRows: async () => 0,
        writeRows: async (_rows, append, flush) => {
          append('entry body', 'first.txt');
          await flush();
          flushed = true;
        },
      });

      // The writer is waiting on flush() with the consumer paused. Buffering
      // data in the archive and emitting 'entry' before the pipe starts flowing
      // reproduces the case where the remaining bytes reach the flowing output
      // without another output.read() call.
      const chunk = Buffer.alloc(1024, 1);
      archive.push(chunk);
      archive.push(chunk);
      archive.emit('entry');

      const reader = stream.getReader();
      const consumed = (async () => {
        let bytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return bytes;
          bytes += value.length;
        }
      })();

      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        consumed.then(bytes => ({ kind: 'done' as const, bytes })),
        new Promise<{ kind: 'timeout' }>(resolve => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), 1000);
        }),
      ]);
      clearTimeout(timer);

      if (outcome.kind === 'timeout') {
        await reader.cancel();
        await consumed.catch(() => {});
        throw new Error('Export stalled after buffered entry data was consumed');
      }
      reader.releaseLock();

      expect(flushed).toBe(true);
      expect(outcome.bytes).toBe(2048);
    } finally {
      delete hooks.createArchive;
    }
  });

  it('lets writeRows flush archiver backpressure mid-batch', async () => {
    const events: string[] = [];
    let writeRowsStarted: () => void = () => {};
    const started = new Promise<void>(resolve => {
      writeRowsStarted = resolve;
    });
    let entryProcessedNotify: () => void = () => {};
    const entryProcessed = new Promise<void>(resolve => {
      entryProcessedNotify = resolve;
    });
    const hooks = (ZipArchive as unknown as { hooks: { onArchive?: (archive: unknown) => void } })
      .hooks;
    hooks.onArchive = archive => {
      (archive as { once: (event: string, listener: () => void) => unknown }).once(
        'entry',
        entryProcessedNotify
      );
    };
    // Large enough that archiver's output queue fills and entry processing waits for a consumer.
    const large = randomBytes(512 * 1024).toString('base64');

    try {
      const stream = streamBatchedZipExport<Row>({
        startedAt: Date.now(),
        maxDurationSeconds: 1800,
        order: 'creation time',
        firstBatch: [row('1'), row('2')],
        fetchBatch: async () => [],
        remainingRows: async () => 0,
        writeRows: async (_rows, append, flush) => {
          append(large, 'first.txt');
          writeRowsStarted();
          await flush();
          events.push('flushed-first');
          append('second', 'second.txt');
          await flush();
          events.push('flushed-second');
        },
      });

      await started;
      // Wait for archiver to finish the entry while the consumer is still paused,
      // so a regression that resolves flush() on the entry event alone cannot slip
      // past the assertion before the entry is processed.
      await entryProcessed;
      // Let any promise continuations queued by the entry event run.
      await new Promise(resolve => setImmediate(resolve));
      expect(events).toEqual([]);

      await drain(stream);

      expect(events).toEqual(['flushed-first', 'flushed-second']);
    } finally {
      delete hooks.onArchive;
    }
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

  it('re-checks authorization before each batch and aborts without writing on refusal', async () => {
    const fetchBatch = jest.fn(async (_after: Row | null): Promise<Row[]> => [row('2')]);
    const writeRows = jest.fn(async () => {});
    const writeSummary = jest.fn();
    const assertAuthorized = jest.fn(async () => {
      throw new Error('export authorization revoked');
    });

    const stream = streamBatchedZipExport<Row>({
      startedAt: Date.now(),
      maxDurationSeconds: 1800,
      order: 'creation time',
      firstBatch: [row('1')],
      fetchBatch,
      remainingRows: async () => 0,
      writeRows,
      writeSummary,
      assertAuthorized,
    });

    await expect(drain(stream)).rejects.toThrow('export authorization revoked');
    expect(assertAuthorized).toHaveBeenCalledTimes(1);
    expect(fetchBatch).not.toHaveBeenCalled();
    expect(writeRows).not.toHaveBeenCalled();
    expect(writeSummary).not.toHaveBeenCalled();
  });

  it('checks authorization on every batch when access remains valid', async () => {
    const assertAuthorized = jest.fn(async () => {});
    const written: string[] = [];

    const stream = streamBatchedZipExport<Row>({
      startedAt: Date.now(),
      maxDurationSeconds: 1800,
      order: 'creation time',
      firstBatch: [row('1')],
      fetchBatch: async after => (after?.id === '1' ? [row('2')] : []),
      remainingRows: async () => 0,
      writeRows: async rows => {
        for (const current of rows) written.push(current.id);
      },
      assertAuthorized,
    });

    await drain(stream);
    expect(assertAuthorized).toHaveBeenCalledTimes(2);
    expect(written).toEqual(['1', '2']);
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
