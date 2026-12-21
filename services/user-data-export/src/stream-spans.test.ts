import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import type { UserDataExportPageParams } from './session-ingest-types';
import { withSpan } from './observability';
import type * as ObservabilityModule from './observability';
import type { ExportCursor } from './contracts';
import type { ExportSpan } from './observability';
import { createSourceAdapters, type SourceAdapter, type SourcePage } from './source-adapters';
import {
  createSessionIngestExportClient,
  type SessionIngestBinding,
  type SessionIngestClientEnv,
} from './session-ingest-client';
import { testSts } from './sts-test-fixture';
import { logSourceFailure, streamExportSources } from './worker';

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

function liveTranscriptEnv(binding: SessionIngestBinding): SessionIngestClientEnv {
  const sts = testSts({});
  return {
    WORKER_ENV: 'production',
    STS_BROKER_CALLER_HMAC_KEY: 'user-data-export-test-broker-key-0123456789',
    STS: {
      ...sts,
      mintTokens: vi.fn(async (request: MintRequest): Promise<MintResult> => ({
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: 'session-ingest-test-token',
          jti: 'jti-stream-spans-test',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      })),
    },
    SESSION_INGEST: binding,
  } as SessionIngestClientEnv;
}

describe('streamExportSources spans', () => {
  it('keeps synthetic transcript canary content out of span fields and failure logs', async () => {
    const canary = 'synthetic-transcript-canary';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const written: string[] = [];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const rpc: SessionIngestBinding = {
      listCliSessionsV2Page: vi.fn(async () => ({ rows: [], nextCursor: null })),
      listSessionClosedTurnsPage: vi.fn(async () => ({ rows: [], nextCursor: null })),
      readSessionTranscriptsPage: vi.fn(async (params: UserDataExportPageParams) => {
        if (!params.cursor) {
          return {
            items: [
              {
                kiloUserId: 'user-1',
                sessionId: 'ses_1',
                itemId: 'message/m1',
                itemType: 'message',
                itemData: `{"canary":"${canary}"}`,
                ingestedAt: 10,
              },
            ],
            nextCursor: { key: ['ses_1', 'user-1', '10', '1'] },
          };
        }
        throw new Error(`Session transcript body ${canary} could not be read`);
      }),
    };
    const adapters = createSourceAdapters({
      warehouseQuery: vi.fn(async () => {
        throw new Error('warehouse should not be read by a live session source');
      }),
      sessionIngest: createSessionIngestExportClient(liveTranscriptEnv(rpc)),
    });
    const adapter = adapters.find(candidate => candidate.name === 'session_transcripts');
    if (!adapter?.readPage) throw new Error('Missing session_transcripts adapter');

    const result = await streamExportSources({
      adapters: [adapter],
      initialAdapter: adapter,
      subject,
      snapshotAt,
      writer: {
        write: vi.fn(async (chunk: Uint8Array) => {
          written.push(decoder.decode(chunk));
        }),
      },
      encoder,
      processingStartedAt: Date.now(),
      onSourceFailed: logSourceFailure,
    });

    expect(result.failedSources).toEqual(['session_transcripts']);
    expect(rpc.readSessionTranscriptsPage).toHaveBeenCalledTimes(2);
    expect(written.join('')).toContain(canary);
    expect(JSON.stringify(recordedSpans.all)).not.toContain(canary);
    expect(
      JSON.stringify([...warn.mock.calls, ...log.mock.calls, ...error.mock.calls])
    ).not.toContain(canary);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"export_source_failed"'));
  });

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
