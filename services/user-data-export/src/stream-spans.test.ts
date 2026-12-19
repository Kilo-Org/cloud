import { afterEach, describe, expect, it, vi } from 'vitest';
import { withSpan } from './observability';
import type * as ObservabilityModule from './observability';
import type { ExportCursor } from './contracts';
import type { ExportSpan } from './observability';
import type { SourceAdapter, SourcePage } from './source-adapters';
import { streamExportSources } from './worker';

type RecordedSpan = {
  name: string;
  fields: Record<string, unknown>;
  parent: RecordedSpan | null;
  ended: boolean;
};

const recordedSpans = vi.hoisted(() => ({
  all: [] as RecordedSpan[],
  events: [] as Array<{ type: 'start' | 'end'; span: RecordedSpan }>,
}));

vi.mock('./observability', async importOriginal => {
  const actual = await importOriginal<typeof ObservabilityModule>();
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const spanContext = new AsyncLocalStorage<RecordedSpan[]>();
  return {
    ...actual,
    withSpan: <T>(
      name: string,
      fields: Record<string, unknown>,
      callback: (span: ExportSpan) => T
    ): T => {
      const stack = spanContext.getStore();
      const span: RecordedSpan = {
        name,
        fields,
        parent: stack?.at(-1) ?? null,
        ended: false,
      };
      recordedSpans.all.push(span);
      recordedSpans.events.push({ type: 'start', span });
      const result = spanContext.run([...(stack ?? []), span], () =>
        callback({ isTraced: true, setAttribute: () => undefined })
      );
      if (
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        typeof (result as { then?: unknown }).then === 'function'
      ) {
        return (result as unknown as Promise<unknown>).finally(() => {
          span.ended = true;
          recordedSpans.events.push({ type: 'end', span });
        }) as T;
      }
      span.ended = true;
      recordedSpans.events.push({ type: 'end', span });
      return result;
    },
  };
});

afterEach(() => {
  recordedSpans.all.length = 0;
  recordedSpans.events.length = 0;
  vi.restoreAllMocks();
});

const subject = { type: 'user' as const, kiloUserId: 'user-1' };
const snapshotAt = '2026-01-01T00:00:00.000000Z';

describe('streamExportSources spans', () => {
  it('keeps page spans sequential while the next page read runs in lookahead', async () => {
    const cursors: (ExportCursor | null)[] = [];
    const adapter: SourceAdapter = {
      name: 'widgets',
      warehouseTable: 'widgets',
      readPage: async ({ cursor }) => {
        cursors.push(cursor);
        // The nested span opens after an await so it only attaches to the page span if
        // async context survives the read's internal suspension points.
        await Promise.resolve();
        return withSpan('postgres_read_page', {}, async (): Promise<SourcePage> => {
          await Promise.resolve();
          return cursor
            ? {
                records: [{ source: 'widgets', field: 'id', value: '2' }],
                nextCursor: null,
              }
            : {
                records: [{ source: 'widgets', field: 'id', value: '1' }],
                nextCursor: { key: ['1'] },
              };
        });
      },
    };
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>(resolve => {
      releaseWrite = resolve;
    });
    let firstWriteStarted!: () => void;
    const writeStarted = new Promise<void>(resolve => {
      firstWriteStarted = resolve;
    });
    let writes = 0;
    const writer = {
      write: vi.fn(async () => {
        writes += 1;
        if (writes === 1) {
          firstWriteStarted();
          await writeGate;
        }
        await withSpan('r2_write', {}, async () => {
          await Promise.resolve();
        });
      }),
    };

    const running = streamExportSources({
      adapters: [adapter],
      initialAdapter: adapter,
      subject,
      snapshotAt,
      writer,
      encoder: new TextEncoder(),
      processingStartedAt: Date.now(),
    });

    await writeStarted;
    expect(cursors).toHaveLength(2);
    releaseWrite();
    await running;

    expect(cursors).toEqual([null, { key: ['1'] }]);

    const pageSpans = recordedSpans.all.filter(span => span.name === 'export_source_page');
    expect(pageSpans.map(span => span.fields)).toEqual([
      { 'export.source': 'widgets', 'export.page.number': 1 },
      { 'export.source': 'widgets', 'export.page.number': 2 },
    ]);
    expect(pageSpans.map(span => span.parent)).toEqual([null, null]);
    expect(pageSpans.every(span => span.ended)).toBe(true);

    // Page spans never overlap: the next page's span opens only after the previous
    // page's write has finished.
    const pageEvents = recordedSpans.events.filter(event => pageSpans.includes(event.span));
    expect(
      pageEvents.map(event => `${event.type}:${String(event.span.fields['export.page.number'])}`)
    ).toEqual(['start:1', 'end:1', 'start:2', 'end:2']);

    // Reads run at the top level, never nested under a page span, so a lookahead read
    // cannot extend or overlap the previous page's span.
    const readSpans = recordedSpans.all.filter(span => span.name === 'postgres_read_page');
    expect(readSpans.map(span => span.parent)).toEqual([null, null]);

    const writeSpans = recordedSpans.all.filter(span => span.name === 'r2_write');
    expect(writeSpans.map(span => span.parent)).toEqual(pageSpans);
  });

  it('leaves no page span open when the loop exits with a lookahead read in flight', async () => {
    let pendingReads = 0;
    const adapter: SourceAdapter = {
      name: 'widgets',
      warehouseTable: 'widgets',
      readPage: async ({ cursor }): Promise<SourcePage> => {
        pendingReads += 1;
        if (!cursor) {
          return {
            records: [{ source: 'widgets', field: 'id', value: '1' }],
            nextCursor: { key: ['1'] },
          };
        }
        // The lookahead read never settles, simulating a hung warehouse query.
        return new Promise<SourcePage>(() => undefined);
      },
    };
    const writer = { write: vi.fn(async () => undefined) };
    let activations = 0;

    await expect(
      streamExportSources({
        adapters: [adapter],
        initialAdapter: adapter,
        subject,
        snapshotAt,
        writer,
        encoder: new TextEncoder(),
        processingStartedAt: Date.now(),
        onActiveSource: () => {
          activations += 1;
          if (activations === 2) throw new Error('source activation failed');
        },
      })
    ).rejects.toThrow('source activation failed');

    expect(pendingReads).toBe(2);
    const pageSpans = recordedSpans.all.filter(span => span.name === 'export_source_page');
    expect(pageSpans).toHaveLength(1);
    expect(pageSpans.every(span => span.ended)).toBe(true);
    expect(recordedSpans.all.every(span => span.ended)).toBe(true);
  });
});
