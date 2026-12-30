import { describe, it, expect, vi } from 'vitest';
import type * as SessionEvents from './session-events';
import type * as ClosedTurnsModule from './ingest/closed-turns';
import type * as SessionAccessModule from './services/session-access';
import { autoTurnClose, manualTurnClose } from './test-fixtures/session-close';

// Mock cloudflare:workers before any imports that might pull in DO code
vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_state: unknown, _env: unknown) {}
  },
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;
    ctx: ExecutionContext;
    constructor() {
      this.env = undefined;
      this.ctx = {
        waitUntil: () => {},
        passThroughOnException: () => {},
      } as unknown as ExecutionContext;
    }
  },
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));

vi.mock('./ingest/closed-turns', async importOriginal => ({
  ...(await importOriginal<typeof ClosedTurnsModule>()),
  recordClosedTurns: vi.fn(async () => 0),
}));

const sessionAccess = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock('./services/session-access', async importOriginal => {
  const actual = await importOriginal<typeof SessionAccessModule>();
  sessionAccess.resolve.mockImplementation(actual.resolveAccessibleKiloSession);
  return { ...actual, resolveAccessibleKiloSession: sessionAccess.resolve };
});

const completion = vi.hoisted(() => ({
  mark: vi.fn(async () => {}),
  wasProcessed: vi.fn(async () => false),
}));
vi.mock('./ingest/staged-upload-completion', () => ({
  markStagedUploadProcessed: completion.mark,
  wasStagedUploadProcessed: completion.wasProcessed,
}));

vi.mock('./dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(),
}));

vi.mock('./dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(),
}));

vi.mock('./dos/SessionAccessCacheDO', () => ({
  getSessionAccessCacheDO: vi.fn(),
}));

vi.mock('./session-events', async importOriginal => {
  const actual = await importOriginal<typeof SessionEvents>();
  return {
    ...actual,
    notifyUserSessionEvent: vi.fn(),
  };
});

// Mock ingest-limits so we can exercise both streaming and SQLite-row compaction thresholds.
vi.mock('./util/ingest-limits', () => ({
  INGEST_CHUNK_MAX_BYTES: 4 * 1024 * 1024,
  INGEST_CHUNK_MAX_ITEMS: 128,
  MAX_INGEST_ITEM_BYTES: 100,
  MAX_SINGLE_ITEM_BYTES: 500,
}));

import { getWorkerDb } from '@kilocode/db/client';
import { recordClosedTurns, closedTurnFromItem, ClosedTurnWriteError } from './ingest/closed-turns';
import { SessionItemSchema } from './types/session-sync';
import { getSessionIngestDO } from './dos/SessionIngestDO';
import { getUserConnectionDO } from './dos/UserConnectionDO';
import { getSessionAccessCacheDO } from './dos/SessionAccessCacheDO';
import { notifyUserSessionEvent } from './session-events';
import { QUEUE_RETRY_DELAY_SECONDS, createItemExtractor, queue } from './queue-consumer';
import { computeSessionMetadataUpdates } from './ingest/metadata';
import { encodeIngestQueueMessage } from './ingest/queue-message';
import { INGEST_CHUNK_MAX_BYTES } from './util/ingest-limits';

const encoder = new TextEncoder();

function mockIngestWithR2(
  ingest: ReturnType<typeof vi.fn>,
  publishPersonalDiff?: ReturnType<typeof vi.fn>
) {
  vi.mocked(getSessionIngestDO).mockImplementation(
    env =>
      ({
        ingest,
        publishPersonalDiff,
        abandonPendingPersonalDiff: async () => {},
        releaseReplayableDiffObjects: async () => {},
        stageR2Object: async (
          params: { key: string },
          body: ReadableStream<Uint8Array> | Uint8Array
        ) => {
          await env.SESSION_INGEST_R2.put(params.key, body);
          return true;
        },
      }) as never
  );
}

function feedAll(extractor: ReturnType<typeof createItemExtractor>, json: string) {
  extractor.tokenizer.write(encoder.encode(json));
  extractor.tokenizer.end();
}

describe('closed turns in the queue', () => {
  it.each([false, true])(
    'preserves producer attribution and retries failed writes: %s',
    async fail => {
      const closedTurn = closedTurnFromItem(SessionItemSchema.parse(autoTurnClose), 456);
      const ingest = vi.fn(async (_items: unknown[]) => ({
        accepted: true,
        changes: [],
        attentionSignals: [],
      }));
      mockIngestWithR2(ingest);
      const query = {
        from: vi.fn(() => query),
        where: vi.fn(() => query),
        limit: vi.fn(async () => [{ session_id: 'ses_turn' }]),
      };
      vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => query) } as never);
      vi.mocked(recordClosedTurns).mockClear();
      if (fail)
        vi.mocked(recordClosedTurns).mockRejectedValueOnce(new ClosedTurnWriteError('57P01'));
      const body = JSON.stringify({ data: [autoTurnClose] });
      const deleteObject = vi.fn(async () => {});
      const env = {
        HYPERDRIVE: { connectionString: 'postgres://unused' },
        SESSION_INGEST_R2: {
          get: vi.fn(async () => new Response(body)),
          put: vi.fn(async () => {}),
          delete: deleteObject,
        },
      } as never;
      const ack = vi.fn();
      const retry = vi.fn();
      await queue(
        {
          messages: [
            {
              body: {
                r2Key: 'ingest/usr_turn/ses_turn/turn',
                kiloUserId: 'usr_turn',
                sessionId: 'ses_turn',
                ingestVersion: 1,
                ingestedAt: 456,
              },
              ack,
              retry,
            },
          ],
        } as never,
        env,
        { waitUntil: vi.fn() } as unknown as ExecutionContext
      );
      expect(ingest.mock.calls[0]?.[0]).toEqual([autoTurnClose]);
      expect(recordClosedTurns).toHaveBeenCalledWith(
        'postgres://unused',
        'usr_turn',
        'ses_turn',
        [closedTurn],
        undefined
      );
      if (fail) {
        expect(retry).toHaveBeenCalledWith({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
        expect(ack).not.toHaveBeenCalled();
        expect(deleteObject).not.toHaveBeenCalledWith('ingest/usr_turn/ses_turn/turn');
      } else {
        expect(ack).toHaveBeenCalledOnce();
        expect(retry).not.toHaveBeenCalled();
        expect(deleteObject).toHaveBeenCalledWith('ingest/usr_turn/ses_turn/turn');
      }
    }
  );
});

describe('closed turns from a malformed staged payload', () => {
  const auto = closedTurnFromItem(SessionItemSchema.parse(autoTurnClose), 456);
  const manual = closedTurnFromItem(SessionItemSchema.parse(manualTurnClose), 456);
  // The second close shares the first one's item row, so the first chunk commits to the DO
  // before the parser reaches the broken tail. The second close is never sent.
  const malformedBody = `{"data":[${JSON.stringify(autoTurnClose)},${JSON.stringify(manualTurnClose)},broken`;

  async function runMalformed(options: {
    body?: string;
    expectedOrganizationId?: string | null;
    writeError?: Error;
    inserted?: number;
    refuseAfter?: { chunks: number; reason: 'deleted' | 'scope_changed' };
  }) {
    const ingest = vi.fn(async (_items: unknown[]) =>
      options.refuseAfter && ingest.mock.calls.length > options.refuseAfter.chunks
        ? { accepted: false, reason: options.refuseAfter.reason, changes: [] }
        : { accepted: true, changes: [], attentionSignals: [] }
    );
    vi.mocked(getSessionIngestDO).mockReturnValue({
      ingest,
      ingestScoped: ingest,
      abandonPendingPersonalDiff: async () => {},
      releaseReplayableDiffObjects: async () => {},
      stageR2Object: async () => true,
    } as never);
    const query = {
      from: vi.fn(() => query),
      where: vi.fn(() => query),
      limit: vi.fn(async () => [{ session_id: 'ses_turn' }]),
    };
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => query) } as never);
    if (options.expectedOrganizationId !== undefined) {
      sessionAccess.resolve.mockResolvedValueOnce({ kiloSessionId: 'ses_turn' } as never);
    }
    vi.mocked(recordClosedTurns).mockReset();
    vi.mocked(recordClosedTurns).mockImplementation(async () => {
      if (options.writeError) throw options.writeError;
      return options.inserted ?? 1;
    });
    const deleteObject = vi.fn(async () => {});
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(options.body ?? malformedBody)),
        put: vi.fn(async () => {}),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await queue(
      {
        messages: [
          {
            body: encodeIngestQueueMessage({
              r2Key: 'ingest/usr_turn/ses_turn/turn',
              kiloUserId: 'usr_turn',
              sessionId: 'ses_turn',
              ingestVersion: 1,
              ingestedAt: 456,
              ...(options.expectedOrganizationId !== undefined && {
                expectedOrganizationId: options.expectedOrganizationId,
              }),
            }),
            ack,
            retry,
            attempts: 1,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );
    const logged = errors.mock.calls;
    errors.mockRestore();
    return { ingest, ack, retry, deleteObject, logged };
  }

  it('writes the closes of committed chunks before acking the malformed payload', async () => {
    const { ingest, ack, retry, deleteObject, logged } = await runMalformed({});
    expect(logged).toContainEqual([
      'Staged ingest object is not parseable JSON',
      expect.objectContaining({ r2Key: 'ingest/usr_turn/ses_turn/turn' }),
    ]);
    expect(logged).not.toContainEqual([
      'Queue message processing failed, will retry',
      expect.anything(),
    ]);

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest.mock.calls[0]?.[0]).toEqual([autoTurnClose]);
    expect(recordClosedTurns).toHaveBeenCalledOnce();
    expect(recordClosedTurns).toHaveBeenCalledWith(
      'postgres://unused',
      'usr_turn',
      'ses_turn',
      [auto],
      undefined
    );
    expect(recordClosedTurns).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.arrayContaining([manual]),
      expect.anything()
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(deleteObject).toHaveBeenCalledWith('ingest/usr_turn/ses_turn/turn');
  });

  it.each([null, '55555555-5555-4555-8555-555555555555'])(
    'passes the scoped organization fence %s to the write',
    async expectedOrganizationId => {
      const { ack } = await runMalformed({ expectedOrganizationId });

      expect(recordClosedTurns).toHaveBeenCalledWith(
        'postgres://unused',
        'usr_turn',
        'ses_turn',
        [auto],
        expectedOrganizationId
      );
      expect(ack).toHaveBeenCalledOnce();
    }
  );

  it('acks when the fence rejects the write, as for a complete payload', async () => {
    const { ack, retry } = await runMalformed({ expectedOrganizationId: null, inserted: 0 });

    expect(recordClosedTurns).toHaveBeenCalledOnce();
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });

  it('keeps the staged payload for a retry when the closed-turn write fails', async () => {
    const { ack, retry, deleteObject } = await runMalformed({
      writeError: new ClosedTurnWriteError('57P01'),
    });

    expect(retry).toHaveBeenCalledWith({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
    expect(ack).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalledWith('ingest/usr_turn/ses_turn/turn');
  });

  it('reports the same committed closes again when the retry replays the payload', async () => {
    await runMalformed({ writeError: new ClosedTurnWriteError('57P01') });
    const firstWrite = vi.mocked(recordClosedTurns).mock.calls[0]?.[3];
    const { ack } = await runMalformed({});

    expect(vi.mocked(recordClosedTurns).mock.calls[0]?.[3]).toEqual(firstWrite);
    expect(ack).toHaveBeenCalledOnce();
  });

  it('does not write closes when nothing reached the DO', async () => {
    const { ingest, ack } = await runMalformed({ body: '{"data":[broken' });

    expect(ingest).not.toHaveBeenCalled();
    expect(recordClosedTurns).toHaveBeenCalledWith(
      'postgres://unused',
      'usr_turn',
      'ses_turn',
      [],
      undefined
    );
    expect(ack).toHaveBeenCalledOnce();
  });

  describe('a later chunk refused by the DO', () => {
    const organizationId = '55555555-5555-4555-8555-555555555555';
    const body = JSON.stringify({ data: [autoTurnClose, manualTurnClose] });

    it.each([null, organizationId])(
      'writes the committed chunks closes once when the scope changed: %s',
      async expectedOrganizationId => {
        const { ingest, ack, retry, deleteObject } = await runMalformed({
          body,
          expectedOrganizationId,
          refuseAfter: { chunks: 1, reason: 'scope_changed' },
        });

        expect(ingest).toHaveBeenCalledTimes(2);
        expect(recordClosedTurns).toHaveBeenCalledOnce();
        expect(recordClosedTurns).toHaveBeenCalledWith(
          'postgres://unused',
          'usr_turn',
          'ses_turn',
          [auto],
          expectedOrganizationId
        );
        expect(ack).toHaveBeenCalledOnce();
        expect(retry).not.toHaveBeenCalled();
        expect(deleteObject).toHaveBeenCalledWith('ingest/usr_turn/ses_turn/turn');
      }
    );

    it('keeps the staged payload for a retry when that write fails', async () => {
      const { ack, retry, deleteObject } = await runMalformed({
        body,
        expectedOrganizationId: organizationId,
        refuseAfter: { chunks: 1, reason: 'scope_changed' },
        writeError: new ClosedTurnWriteError('57P01'),
      });

      expect(retry).toHaveBeenCalledWith({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
      expect(ack).not.toHaveBeenCalled();
      expect(deleteObject).not.toHaveBeenCalledWith('ingest/usr_turn/ses_turn/turn');
    });

    it('acks when the write finds the scope revoked', async () => {
      const { ack, retry, deleteObject } = await runMalformed({
        body,
        expectedOrganizationId: organizationId,
        refuseAfter: { chunks: 1, reason: 'scope_changed' },
        inserted: 0,
      });

      expect(recordClosedTurns).toHaveBeenCalledOnce();
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      expect(deleteObject).toHaveBeenCalledWith('ingest/usr_turn/ses_turn/turn');
    });

    it('reports the same committed closes again when the retry replays the payload', async () => {
      const refused = {
        body,
        expectedOrganizationId: organizationId,
        refuseAfter: { chunks: 1, reason: 'scope_changed' as const },
      };
      await runMalformed({ ...refused, writeError: new ClosedTurnWriteError('57P01') });
      const firstWrite = vi.mocked(recordClosedTurns).mock.calls[0]?.[3];
      const { ack } = await runMalformed(refused);

      expect(firstWrite).toEqual([auto]);
      expect(vi.mocked(recordClosedTurns).mock.calls[0]?.[3]).toEqual(firstWrite);
      expect(ack).toHaveBeenCalledOnce();
    });

    it.each([undefined, organizationId])(
      'writes no closes for a deleted session: %s',
      async expectedOrganizationId => {
        const { ingest, ack } = await runMalformed({
          body,
          ...(expectedOrganizationId !== undefined && { expectedOrganizationId }),
          refuseAfter: { chunks: 1, reason: 'deleted' },
        });

        expect(ingest).toHaveBeenCalledTimes(2);
        expect(recordClosedTurns).not.toHaveBeenCalled();
        expect(ack).toHaveBeenCalledOnce();
      }
    );
  });

  it('collects the first close per turn as the chunks commit', async () => {
    const replayed = { ...autoTurnClose, data: { ...autoTurnClose.data, reason: 'interrupted' } };
    const { ingest } = await runMalformed({
      body: JSON.stringify({ data: [autoTurnClose, replayed] }),
    });

    expect(ingest).toHaveBeenCalledTimes(2);
    expect(recordClosedTurns).toHaveBeenCalledOnce();
    expect(vi.mocked(recordClosedTurns).mock.calls[0]?.[3]).toEqual([auto]);
  });
});

describe('createItemExtractor', () => {
  it('parses items from valid { data: [...] } payload', () => {
    const ext = createItemExtractor('test-key');
    const payload = JSON.stringify({
      data: [
        { type: 'session', data: { title: 'Hello' } },
        { type: 'message', data: { id: 'msg_1' } },
      ],
    });

    feedAll(ext, payload);

    expect(ext.pending).toHaveLength(2);
    expect(ext.pending[0]).toEqual({ type: 'session', data: { title: 'Hello' } });
    expect(ext.pending[1]).toEqual({ type: 'message', data: { id: 'msg_1' } });
    expect(ext.getParseError()).toBeNull();
  });

  it('handles empty data array', () => {
    const ext = createItemExtractor('test-key');
    feedAll(ext, JSON.stringify({ data: [] }));

    expect(ext.pending).toHaveLength(0);
    expect(ext.getParseError()).toBeNull();
  });

  it('skips oversized items (byte budget)', () => {
    const ext = createItemExtractor('test-key');

    const bigValue = 'x'.repeat(600);
    const payload = JSON.stringify({
      data: [
        { type: 'big', data: { content: bigValue } },
        { type: 'small', data: { ok: true } },
      ],
    });

    feedAll(ext, payload);

    expect(ext.pending).toHaveLength(1);
    expect(ext.pending[0]).toEqual({ type: 'small', data: { ok: true } });
  });

  it('clears skippingItem when oversize item ends on closing brace', () => {
    const ext = createItemExtractor('test-key');

    // A flat object (no nested braces) that exceeds budget — the closing }
    // is the token that triggers the budget check AND ends the item at depth=2
    const bigValue = 'y'.repeat(600);
    const payload = JSON.stringify({
      data: [{ big: bigValue }, { type: 'after', ok: true }],
    });

    feedAll(ext, payload);

    expect(ext.pending).toHaveLength(1);
    expect(ext.pending[0]).toEqual({ type: 'after', ok: true });
  });

  it('sets parseError on malformed JSON', () => {
    const ext = createItemExtractor('test-key');

    ext.tokenizer.write(encoder.encode('{ data: ['));
    ext.tokenizer.end();

    expect(ext.getParseError()).toBeInstanceOf(Error);
  });

  it('preserves lexical-only parsing for concatenated roots', () => {
    const ext = createItemExtractor('test-key');
    feedAll(ext, '{}{}');

    expect(ext.getParseError()).toBeNull();
  });

  it('counts a large array entry once without treating it as an oversized object', () => {
    const ext = createItemExtractor('test-key', { logOversizedItems: false });
    feedAll(
      ext,
      JSON.stringify({
        data: [Array.from({ length: 600 }, () => 'x'), { type: 'message', data: { id: 'msg_1' } }],
      })
    );

    expect(ext.getSkippedItemCount()).toBe(1);
    expect(ext.getOversizedItemCount()).toBe(0);
    expect(ext.pending).toEqual([{ type: 'message', data: { id: 'msg_1' } }]);
  });

  it('ignores non-data top-level keys', () => {
    const ext = createItemExtractor('test-key');
    const payload = JSON.stringify({
      meta: { version: 1 },
      other: [{ type: 'ignored' }],
      data: [{ type: 'included', data: {} }],
    });

    feedAll(ext, payload);

    expect(ext.pending).toHaveLength(1);
    expect(ext.pending[0]).toEqual({ type: 'included', data: {} });
  });
});

describe('queue', () => {
  it('delays failed queue message retries to avoid immediately hammering hot DOs', async () => {
    const limit = vi.fn(async () => [{ session_id: 'ses_retry' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: { get: vi.fn(async () => null) },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_retry/ses_retry/retry-missing',
              kiloUserId: 'usr_retry',
              sessionId: 'ses_retry',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledWith({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
  });

  it('settles an abandoned pending diff proof only on the last delivery', async () => {
    const limit = vi.fn(async () => [{ session_id: 'ses_settle' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);
    const ingest = vi.fn(async () => {
      throw new Error('SessionIngestDO unavailable');
    });
    const abandonPendingPersonalDiff = vi.fn(async () => {});
    vi.mocked(getSessionIngestDO).mockReturnValue({ ingest, abandonPendingPersonalDiff } as never);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(
          async () => new Response('{"data":[{"type":"session_status","data":{"status":"idle"}}]}')
        ),
      },
    } as never;
    const deliver = (attempts: number) =>
      queue(
        {
          messages: [
            {
              body: {
                r2Key: 'ingest/usr_settle/ses_settle/settle',
                kiloUserId: 'usr_settle',
                sessionId: 'ses_settle',
                ingestVersion: 1,
                ingestedAt: 1,
              },
              attempts,
              ack: vi.fn(),
              retry: vi.fn(),
            },
          ],
        } as never,
        env,
        { waitUntil: vi.fn() } as unknown as ExecutionContext
      );

    await deliver(2);
    expect(abandonPendingPersonalDiff).not.toHaveBeenCalled();
    await deliver(11);
    expect(abandonPendingPersonalDiff).toHaveBeenCalledExactlyOnceWith(
      'ingest/usr_settle/ses_settle/settle'
    );
  });

  it('retries derived object cleanup after the source was deleted', async () => {
    const row = { session_id: 'ses_cleanup' };
    vi.mocked(getWorkerDb).mockReturnValue({
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }),
    } as never);
    const stageR2Object = vi.fn(async () => true);
    const releaseReplayableDiffObjects = vi.fn(async () => {});
    releaseReplayableDiffObjects.mockRejectedValueOnce(new Error('delete failed'));
    vi.mocked(getSessionIngestDO).mockReturnValue({
      stageR2Object,
      releaseReplayableDiffObjects,
      abandonPendingPersonalDiff: async () => {},
      ingest: async () => ({ changes: [] }),
    } as never);
    let source = true;
    let terminal = false;
    completion.mark.mockImplementationOnce(async () => {
      terminal = true;
    });
    completion.wasProcessed.mockImplementationOnce(async () => terminal);
    const wire = JSON.stringify({
      data: [{ type: 'session_diff', data: [{ file: 'a.ts', patch: 'x'.repeat(150) }] }],
    });
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: async () => (source ? new Response(wire) : null),
        delete: async () => {
          expect(terminal).toBe(true);
          source = false;
        },
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();
    const deliver = (attempts: number) =>
      queue(
        {
          messages: [
            {
              body: {
                r2Key: 'ingest/usr_cleanup/ses_cleanup/cleanup',
                kiloUserId: 'usr_cleanup',
                sessionId: row.session_id,
                ingestVersion: 1,
                ingestedAt: 1,
              },
              attempts,
              ack,
              retry,
            },
          ],
        } as never,
        env,
        { waitUntil: vi.fn() } as never
      );
    await deliver(1);
    expect(source).toBe(false);
    expect(retry).toHaveBeenCalledOnce();
    expect(ack).not.toHaveBeenCalled();
    await deliver(2);
    expect(ack).toHaveBeenCalledOnce();
    expect(stageR2Object).toHaveBeenCalledOnce();
    expect(releaseReplayableDiffObjects.mock.calls).toEqual([
      ['ingest/usr_cleanup/ses_cleanup/cleanup'],
      ['ingest/usr_cleanup/ses_cleanup/cleanup'],
    ]);
  });

  it.each(['personal', 'offloaded', 'late-org', 'truncated', 'extractor-skip'] as const)(
    'proves only a complete personal envelope (%s)',
    async variant => {
      const receipt = { receipt: 'stored-write', version: 'stored-version' };
      const ingest = vi.fn(async (...args: unknown[]) => ({
        changes: [],
        ...(args[6] !== undefined && { personalDiff: receipt }),
      }));
      const publishPersonalDiff = vi.fn(async () => {});
      mockIngestWithR2(ingest, publishPersonalDiff);
      const limit = vi.fn(async () => [{ session_id: 'ses_queued_diff' }]);
      const where = vi.fn(() => ({ limit }));
      const from = vi.fn(() => ({ where }));
      vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);
      const diff = {
        type: 'session_diff',
        orgId: null,
        data: variant === 'offloaded' ? [{ file: 'edit.ts', patch: 'x'.repeat(150) }] : [],
      };
      const data = [
        { type: 'kilo_meta', data: { platform: 'cli' } },
        diff,
        ...(variant === 'late-org'
          ? [
              {
                type: 'kilo_meta',
                data: { platform: 'cli', orgId: '46b3b63c-a1e4-451d-992b-46835320ce55' },
              },
            ]
          : []),
        ...(variant === 'extractor-skip' ? [3] : []),
      ];
      const wire = JSON.stringify({ data });
      const env = {
        HYPERDRIVE: { connectionString: 'postgres://unused' },
        SESSION_INGEST_R2: {
          get: async () => new Response(variant === 'truncated' ? wire.slice(0, -1) : wire),
          put: vi.fn(async () => undefined),
          delete: vi.fn(async () => undefined),
        },
      } as never;
      const ack = vi.fn();
      await queue(
        {
          messages: [
            {
              body: {
                r2Key: 'ingest/usr_queued_diff/ses_queued_diff/diff',
                kiloUserId: 'usr_queued_diff',
                sessionId: 'ses_queued_diff',
                ingestVersion: 1,
                ingestedAt: 1,
              },
              ack,
              retry: vi.fn(),
            },
          ],
        } as never,
        env,
        { waitUntil: vi.fn() } as unknown as ExecutionContext
      );
      expect(ack).toHaveBeenCalledOnce();
      if (variant !== 'late-org' && variant !== 'extractor-skip') {
        expect(ingest.mock.calls[0]?.[6]).toEqual({
          uploadKey: 'ingest/usr_queued_diff/ses_queued_diff/diff',
        });
      }
      const items = ingest.mock.calls.flatMap(([batch]) => (Array.isArray(batch) ? batch : []));
      expect(items).toContainEqual(variant === 'offloaded' ? { ...diff, data: [] } : diff);
      if (variant === 'personal' || variant === 'offloaded') {
        expect(publishPersonalDiff).toHaveBeenCalledExactlyOnceWith(
          receipt.receipt,
          receipt.version
        );
      } else if (variant === 'truncated' || variant === 'extractor-skip') {
        expect(publishPersonalDiff).toHaveBeenCalledExactlyOnceWith(receipt.receipt, null);
      } else {
        expect(publishPersonalDiff).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    {
      type: 'message',
      data: { id: 'msg_compacted', sessionID: 'ses_compacted', content: 'x'.repeat(150) },
      identity: 'message/msg_compacted',
      projection: { id: 'msg_compacted' },
    },
    {
      type: 'part',
      data: {
        id: 'part_compacted',
        messageID: 'msg_compacted',
        type: 'tool',
        output: 'x'.repeat(150),
      },
      identity: 'part/msg_compacted/part_compacted',
      projection: { id: 'part_compacted', messageID: 'msg_compacted', type: 'other' },
    },
    {
      type: 'part',
      data: { id: 'part_compacted', messageID: 'msg_compacted', output: 'x'.repeat(150) },
      identity: 'part/msg_compacted/part_compacted',
      projection: { id: 'part_compacted', messageID: 'msg_compacted' },
    },
  ])(
    'passes the bounded oversized $type projection and R2 reference into ingest',
    async fixture => {
      const ingest = vi.fn(async () => ({ changes: [] }));
      mockIngestWithR2(ingest);
      const limit = vi.fn(async () => [{ session_id: 'ses_compacted' }]);
      const where = vi.fn(() => ({ limit }));
      const from = vi.fn(() => ({ where }));
      vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);
      const { type, data, identity, projection } = fixture;
      const body = JSON.stringify({ data: [{ type, data }] });
      const put = vi.fn(async (_key: string, _body: ReadableStream<Uint8Array>) => undefined);
      const deleteObject = vi.fn(async () => undefined);
      const env = {
        HYPERDRIVE: { connectionString: 'postgres://unused' },
        SESSION_INGEST_R2: {
          get: vi.fn(async () => new Response(body)),
          put,
          delete: deleteObject,
        },
      } as never;
      const ack = vi.fn();
      const retry = vi.fn();
      const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

      await queue(
        {
          messages: [
            {
              body: {
                r2Key: 'ingest/usr_compacted/ses_compacted/items',
                kiloUserId: 'usr_compacted',
                sessionId: 'ses_compacted',
                ingestVersion: 1,
                ingestedAt: 456,
              },
              ack,
              retry,
            },
          ],
        } as never,
        env,
        ctx
      );

      const expectedR2Key = `items/usr_compacted/ses_compacted/${identity}/456`;
      expect(put).toHaveBeenCalledWith(expectedR2Key, expect.any(Uint8Array));
      expect(await new Response(put.mock.calls[0][1]).text()).toBe(JSON.stringify(data));
      expect(ingest).toHaveBeenCalledWith(
        [{ type, data: projection }],
        'usr_compacted',
        'ses_compacted',
        1,
        456,
        { [identity]: expectedR2Key },
        undefined
      );
      expect(deleteObject).toHaveBeenCalledWith('ingest/usr_compacted/ses_compacted/items');
      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
    }
  );

  it('passes a slim oversized kilo_meta and its R2 reference into ingest', async () => {
    const ingest = vi.fn(async () => ({ changes: [] }));
    mockIngestWithR2(ingest);
    const limit = vi.fn(async () => [{ session_id: 'ses_meta' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);
    // Data above MAX_INGEST_ITEM_BYTES (100) but within MAX_SINGLE_ITEM_BYTES (500), so the
    // item reaches the projection path instead of being skipped during streaming.
    const data = { platform: 'x'.repeat(100) };
    const body = JSON.stringify({ data: [{ type: 'kilo_meta', data }] });
    const put = vi.fn(async (_key: string, _body: ReadableStream<Uint8Array>) => undefined);
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put,
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_meta/ses_meta/meta',
              kiloUserId: 'usr_meta',
              sessionId: 'ses_meta',
              ingestVersion: 1,
              ingestedAt: 456,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    const expectedR2Key = 'items/usr_meta/ses_meta/kilo_meta/456';
    expect(put).toHaveBeenCalledWith(expectedR2Key, expect.any(Uint8Array));
    expect(await new Response(put.mock.calls[0][1]).text()).toBe(JSON.stringify(data));
    expect(ingest).toHaveBeenCalledTimes(1);
    const [sentItems] = ingest.mock.calls[0] as unknown as [Array<{ data: unknown }>];
    expect(sentItems).toEqual([{ type: 'kilo_meta', data }]);
    // The DO keeps its metadata source bounded: the projection is the parsed item's
    // bounded fields, and the RPC payload stays far inside the chunk budget.
    expect(encoder.encode(JSON.stringify(sentItems)).byteLength).toBeLessThan(
      INGEST_CHUNK_MAX_BYTES
    );
    expect(ingest).toHaveBeenCalledWith(
      [{ type: 'kilo_meta', data }],
      'usr_meta',
      'ses_meta',
      1,
      456,
      { kilo_meta: expectedR2Key },
      undefined
    );
    expect(deleteObject).toHaveBeenCalledWith('ingest/usr_meta/ses_meta/meta');
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('passes a slim oversized session_status and its R2 reference into ingest', async () => {
    const ingest = vi.fn(async () => ({ changes: [] }));
    mockIngestWithR2(ingest);
    const limit = vi.fn(async () => [{ session_id: 'ses_status' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);
    const data = { status: 'x'.repeat(64), previousStatus: 'y'.repeat(64) };
    const body = JSON.stringify({ data: [{ type: 'session_status', data }] });
    const put = vi.fn(async (_key: string, _body: ReadableStream<Uint8Array>) => undefined);
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put,
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_status/ses_status/status',
              kiloUserId: 'usr_status',
              sessionId: 'ses_status',
              ingestVersion: 1,
              ingestedAt: 456,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    const expectedR2Key = 'items/usr_status/ses_status/session_status/456';
    expect(put).toHaveBeenCalledWith(expectedR2Key, expect.any(Uint8Array));
    expect(await new Response(put.mock.calls[0][1]).text()).toBe(JSON.stringify(data));
    expect(ingest).toHaveBeenCalledTimes(1);
    const [sentItems] = ingest.mock.calls[0] as unknown as [Array<{ data: unknown }>];
    expect(sentItems).toEqual([{ type: 'session_status', data }]);
    expect(encoder.encode(JSON.stringify(sentItems)).byteLength).toBeLessThan(
      INGEST_CHUNK_MAX_BYTES
    );
    expect(ingest).toHaveBeenCalledWith(
      [{ type: 'session_status', data }],
      'usr_status',
      'ses_status',
      1,
      456,
      { session_status: expectedR2Key },
      undefined
    );
    expect(deleteObject).toHaveBeenCalledWith('ingest/usr_status/ses_status/status');
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('splits duplicate item identities so inline updates do not reuse prior R2 refs', async () => {
    const ingest = vi.fn(async () => ({ changes: [] }));
    mockIngestWithR2(ingest);
    const limit = vi.fn(async () => [{ session_id: 'ses_duplicate' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);

    const oversizedData = { id: 'msg_same', content: 'x'.repeat(150) };
    const inlineData = { id: 'msg_same', content: 'small' };
    const oversizedItem = { type: 'message', data: oversizedData };
    const inlineItem = { type: 'message', data: inlineData };
    const body = JSON.stringify({ data: [oversizedItem, inlineItem] });
    const put = vi.fn(async (_key: string, _body: ReadableStream<Uint8Array>) => undefined);
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put,
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_duplicate/ses_duplicate/duplicate',
              kiloUserId: 'usr_duplicate',
              sessionId: 'ses_duplicate',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    const expectedR2Key = 'items/usr_duplicate/ses_duplicate/message/msg_same/1';
    expect(put).toHaveBeenCalledWith(expectedR2Key, expect.any(Uint8Array));
    expect(await new Response(put.mock.calls[0][1]).text()).toBe(JSON.stringify(oversizedData));
    expect(ingest).toHaveBeenCalledTimes(2);
    expect(ingest).toHaveBeenNthCalledWith(
      1,
      [{ type: 'message', data: { id: 'msg_same' } }],
      'usr_duplicate',
      'ses_duplicate',
      1,
      1,
      { 'message/msg_same': expectedR2Key },
      undefined
    );
    expect(ingest).toHaveBeenNthCalledWith(
      2,
      [inlineItem],
      'usr_duplicate',
      'ses_duplicate',
      1,
      1,
      undefined,
      undefined
    );
    expect(deleteObject).toHaveBeenCalledWith('ingest/usr_duplicate/ses_duplicate/duplicate');
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('skips an oversized single JSON string item and ingests its sibling', async () => {
    const ingest = vi.fn(async () => ({ changes: [] }));
    mockIngestWithR2(ingest);
    const limit = vi.fn(async () => [{ session_id: 'ses_string_cap' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);

    const body = JSON.stringify({
      data: [
        { type: 'message', data: { id: 'msg_big', content: 'x'.repeat(20_000) } },
        { type: 'message', data: { id: 'msg_after' } },
      ],
    });
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_string/ses_string_cap/string',
              kiloUserId: 'usr_string',
              sessionId: 'ses_string_cap',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );
    error.mockRestore();

    expect(ingest).toHaveBeenCalledExactlyOnceWith(
      [{ type: 'message', data: { id: 'msg_after' } }],
      'usr_string',
      'ses_string_cap',
      1,
      1,
      undefined,
      undefined
    );
    expect(deleteObject).toHaveBeenCalledWith('ingest/usr_string/ses_string_cap/string');
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('stages a large session diff before subsequent items and ingests it last', async () => {
    const receipt = { receipt: 'stored-write', version: 'stored-version' };
    const ingest = vi.fn(async (...args: unknown[]) => ({
      changes: [],
      ...(args[6] !== undefined && { personalDiff: receipt }),
    }));
    const publishPersonalDiff = vi.fn(async () => {});
    mockIngestWithR2(ingest, publishPersonalDiff);
    const limit = vi.fn(async () => [{ session_id: 'ses_diff_order' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);

    const diff = {
      type: 'session_diff',
      orgId: null,
      data: [{ file: 'big.ts', patch: 'x'.repeat(150) }],
    };
    const message = { type: 'message', data: { id: 'msg_big', content: 'y'.repeat(150) } };
    const body = JSON.stringify({ data: [diff, message] });
    const put = vi.fn(async (_key: string, _body: Uint8Array) => undefined);
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put,
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_diff_order/ses_diff_order/diff',
              kiloUserId: 'usr_diff_order',
              sessionId: 'ses_diff_order',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    const putKeys = put.mock.calls.map(([key]) => key);
    expect(putKeys).toHaveLength(2);
    expect(putKeys[0]).toContain('/session_diff/replayable/');
    expect(putKeys[1]).toContain('/message/msg_big/');
    expect(ingest).toHaveBeenCalledTimes(1);
    const [items, , , , , r2References] = ingest.mock.calls[0] as unknown as [
      Array<{ type: string; data: unknown; orgId?: unknown }>,
      unknown,
      unknown,
      unknown,
      unknown,
      Record<string, string> | undefined,
    ];
    expect(items).toEqual([
      { type: 'message', data: { id: 'msg_big' } },
      { type: 'session_diff', data: [], orgId: null },
    ]);
    expect(r2References).toEqual({
      'message/msg_big': putKeys[1],
      session_diff: putKeys[0],
    });
    expect(publishPersonalDiff).toHaveBeenCalledExactlyOnceWith(receipt.receipt, receipt.version);
    expect(deleteObject).toHaveBeenCalledWith('ingest/usr_diff_order/ses_diff_order/diff');
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('replaces a superseded offloaded session diff and ingests only the last one', async () => {
    const receipt = { receipt: 'last-receipt', version: 'last-version' };
    const ingest = vi.fn(async (...args: unknown[]) => ({
      changes: [],
      ...(args[6] !== undefined && { personalDiff: receipt }),
    }));
    const publishPersonalDiff = vi.fn(async () => {});
    mockIngestWithR2(ingest, publishPersonalDiff);
    const limit = vi.fn(async () => [{ session_id: 'ses_diff_superseded' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);

    const firstDiff = {
      type: 'session_diff',
      orgId: null,
      data: [{ file: 'first.ts', patch: 'x'.repeat(150) }],
    };
    const lastDiff = {
      type: 'session_diff',
      orgId: null,
      data: [{ file: 'last.ts', patch: 'y'.repeat(160) }],
    };
    const body = JSON.stringify({ data: [firstDiff, lastDiff] });
    const put = vi.fn(async (_key: string, _body: Uint8Array) => undefined);
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put,
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_diff_super/ses_diff_superseded/super',
              kiloUserId: 'usr_diff_super',
              sessionId: 'ses_diff_superseded',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    const putKeys = put.mock.calls.map(([key]) => key);
    expect(putKeys).toHaveLength(2);
    expect(deleteObject).toHaveBeenCalledWith(putKeys[0]);
    expect(ingest).toHaveBeenCalledTimes(1);
    const [items] = ingest.mock.calls[0] as unknown as [Array<{ type: string; data: unknown }>];
    expect(items).toEqual([{ type: 'session_diff', data: [], orgId: null }]);
    expect(await new Response(put.mock.calls[1]![1]).text()).toContain('last.ts');
    expect(publishPersonalDiff).toHaveBeenCalledExactlyOnceWith(receipt.receipt, receipt.version);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('batches all items in a message into a single DO ingest call', async () => {
    const ingest = vi.fn(async () => ({ changes: [] }));
    mockIngestWithR2(ingest);
    const limit = vi.fn(async () => [{ session_id: 'ses_batch' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);

    const items = [
      { type: 'session', data: { title: 'Hello' } },
      { type: 'message', data: { id: 'msg_1' } },
      { type: 'part', data: { id: 'part_1', messageID: 'msg_1' } },
    ];
    const body = JSON.stringify({ data: items });
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_batch/ses_batch/batch',
              kiloUserId: 'usr_batch',
              sessionId: 'ses_batch',
              ingestVersion: 1,
              ingestedAt: 789,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest).toHaveBeenCalledWith(
      items,
      'usr_batch',
      'ses_batch',
      1,
      789,
      undefined,
      undefined
    );
    expect(deleteObject).toHaveBeenCalledWith('ingest/usr_batch/ses_batch/batch');
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('deletes and acknowledges staging when the session DO is tombstoned', async () => {
    const ingest = vi.fn(
      async () => ({ accepted: false, reason: 'deleted', changes: [] }) as const
    );
    mockIngestWithR2(ingest);
    const limit = vi.fn(async () => [{ session_id: 'ses_tombstoned' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    const transaction = vi.fn();
    vi.mocked(getWorkerDb).mockReturnValue({
      select: vi.fn(() => ({ from })),
      transaction,
    } as never);

    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(
          async () =>
            new Response(
              JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_tombstoned' } }] })
            )
        ),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_tombstoned/ses_tombstoned/tombstoned',
              kiloUserId: 'usr_tombstoned',
              sessionId: 'ses_tombstoned',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(transaction).not.toHaveBeenCalled();
    expect(deleteObject).toHaveBeenCalledWith('ingest/usr_tombstoned/ses_tombstoned/tombstoned');
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('acknowledges a tombstone without parsing a malformed trailing suffix', async () => {
    const ingest = vi.fn(
      async () => ({ accepted: false, reason: 'deleted', changes: [] }) as const
    );
    mockIngestWithR2(ingest);
    const limit = vi.fn(async () => [{ session_id: 'ses_tombstoned_tail' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);

    const items = Array.from({ length: 128 }, (_, index) => ({
      type: 'message',
      data: { id: `msg_${index}` },
    }));
    const body = `{"data":[${items.map(item => JSON.stringify(item)).join(',')},broken`;
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_tombstoned_tail/ses_tombstoned_tail/tombstoned-tail',
              kiloUserId: 'usr_tombstoned_tail',
              sessionId: 'ses_tombstoned_tail',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(deleteObject).toHaveBeenCalledWith(
      'ingest/usr_tombstoned_tail/ses_tombstoned_tail/tombstoned-tail'
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('does not stage a duplicate item after its preceding chunk is tombstoned', async () => {
    const ingest = vi.fn(
      async () => ({ accepted: false, reason: 'deleted', changes: [] }) as const
    );
    mockIngestWithR2(ingest);
    const limit = vi.fn(async () => [{ session_id: 'ses_tombstoned_duplicate' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);

    const item = { type: 'message', data: { id: 'msg_duplicate' } };
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(JSON.stringify({ data: [item, item] }))),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key:
                'ingest/usr_tombstoned_duplicate/ses_tombstoned_duplicate/tombstoned-duplicate',
              kiloUserId: 'usr_tombstoned_duplicate',
              sessionId: 'ses_tombstoned_duplicate',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(deleteObject).toHaveBeenCalledWith(
      'ingest/usr_tombstoned_duplicate/ses_tombstoned_duplicate/tombstoned-duplicate'
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('splits a message past the chunk cap into ordered DO ingest calls', async () => {
    // 129 items exceed INGEST_CHUNK_MAX_ITEMS (128) -> two chunks: 128 then 1.
    // Both chunks must commit in order; non-empty changes trigger the final metadata flush.
    const ingest = vi.fn(async (items: unknown[]) =>
      items.length === 128
        ? { changes: [{ name: 'title', value: 'Hello' }] }
        : { changes: [{ name: 'gitBranch', value: 'main' }] }
    );
    mockIngestWithR2(ingest);

    const transaction = vi.fn(async () => null);
    const limit = vi.fn(async () => [{ session_id: 'ses_split' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn(() => ({ from }));
    vi.mocked(getWorkerDb).mockReturnValue({ select, transaction } as never);

    const items = Array.from({ length: 129 }, (_, i) => ({
      type: 'message',
      data: { id: `msg_${i}` },
    }));
    const body = JSON.stringify({ data: items });
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_split/ses_split/split',
              kiloUserId: 'usr_split',
              sessionId: 'ses_split',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(ingest).toHaveBeenCalledTimes(2);
    expect(ingest).toHaveBeenNthCalledWith(
      1,
      items.slice(0, 128),
      'usr_split',
      'ses_split',
      1,
      1,
      undefined,
      undefined
    );
    expect(ingest).toHaveBeenNthCalledWith(
      2,
      items.slice(128),
      'usr_split',
      'ses_split',
      1,
      1,
      undefined,
      undefined
    );
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(deleteObject).toHaveBeenCalledWith('ingest/usr_split/ses_split/split');
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it('retries the message when DO ingest fails instead of dropping items', async () => {
    const ingest = vi.fn(async () => {
      throw new Error('Durable Object is overloaded.');
    });
    mockIngestWithR2(ingest);
    const limit = vi.fn(async () => [{ session_id: 'ses_overload' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);

    const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_overload/ses_overload/overload',
              kiloUserId: 'usr_overload',
              sessionId: 'ses_overload',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(retry).toHaveBeenCalledWith({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
    expect(ack).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it('cancels the unread R2 stream when item processing fails', async () => {
    const ingest = vi.fn(async () => {
      throw new Error('Durable Object is overloaded.');
    });
    mockIngestWithR2(ingest);

    const limit = vi.fn(async () => [{ session_id: 'ses_cancel' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);

    const items = Array.from({ length: 128 }, (_, i) => ({
      type: 'message',
      data: { id: `msg_${i}` },
    }));
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify({ data: items })));
      },
      cancel,
    });
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => ({ body })),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_cancel/ses_cancel/cancel',
              kiloUserId: 'usr_cancel',
              sessionId: 'ses_cancel',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledWith({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
    expect(ack).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it('answers a request whose payload is not JSON', async () => {
    const ingest = vi.fn(async () => ({ changes: [] }));
    mockIngestWithR2(ingest);

    const transaction = vi.fn(async () => null);
    const limit = vi.fn(async () => [{ session_id: 'ses_malformed' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn(() => ({ from }));
    vi.mocked(getWorkerDb).mockReturnValue({ select, transaction } as never);

    const body = '{"data":[{"type":"message","data":{"id":"msg_1"}},broken';
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_malformed/ses_malformed/malformed',
              kiloUserId: 'usr_malformed',
              sessionId: 'ses_malformed',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            attempts: 2,
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(ingest).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(deleteObject).toHaveBeenCalledWith('ingest/usr_malformed/ses_malformed/malformed');
    expect(error).toHaveBeenCalledWith(
      'Staged ingest object is not parseable JSON',
      expect.objectContaining({ r2Key: 'ingest/usr_malformed/ses_malformed/malformed' })
    );
    error.mockRestore();
  });

  it('stops reading a malformed multi-chunk payload after the first tokenizer error', async () => {
    const ingest = vi.fn(async () => ({ changes: [] }));
    mockIngestWithR2(ingest);

    const limit = vi.fn(async () => [{ session_id: 'ses_malformed_chunks' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn(() => ({ from }));
    vi.mocked(getWorkerDb).mockReturnValue({ select } as never);

    const chunks = [
      encoder.encode(
        '{"data":[{"type":"message","data":{"id":"msg_1"}},{"type":"message","data":{"id":"'
      ),
      encoder.encode('\u0000'),
      ...Array.from({ length: 8 }, (_, i) => encoder.encode(`,"chunk_${i}"`)),
    ];
    let readIndex = 0;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[readIndex++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
      cancel,
    });
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => ({ body })),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_malformed_chunks/ses_malformed_chunks/malformed-chunks',
              kiloUserId: 'usr_malformed_chunks',
              sessionId: 'ses_malformed_chunks',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            attempts: 1,
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    const tokenizerErrors = error.mock.calls.filter(
      ([message]) => message === 'Tokenizer error in queue consumer'
    );
    expect(tokenizerErrors).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      'Staged ingest object is not parseable JSON',
      expect.objectContaining({
        r2Key: 'ingest/usr_malformed_chunks/ses_malformed_chunks/malformed-chunks',
      })
    );
    expect(readIndex).toBeLessThan(chunks.length);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(deleteObject).toHaveBeenCalledWith(
      'ingest/usr_malformed_chunks/ses_malformed_chunks/malformed-chunks'
    );
    error.mockRestore();
  });

  it('flushes already-committed metadata changes when a later chunk fails', async () => {
    // First chunk (128 items) commits and reports a metadata change; the second
    // chunk's ingest fails. The committed change must reach Postgres before the
    // message is retried — on reprocessing the DO won't re-emit it (its stored
    // value already matches), so it would otherwise be lost.
    let ingestCalls = 0;
    const ingest = vi.fn(async () => {
      ingestCalls += 1;
      if (ingestCalls === 1) return { changes: [{ name: 'title', value: 'Hello' }] };
      throw new Error('Durable Object is overloaded.');
    });
    mockIngestWithR2(ingest);

    // db.select powers the session-exists guard; db.transaction is the metadata flush.
    const transaction = vi.fn(async () => null);
    const limit = vi.fn(async () => [{ session_id: 'ses_partial' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn(() => ({ from }));
    vi.mocked(getWorkerDb).mockReturnValue({ select, transaction } as never);

    // 129 items -> chunk 1 = 128 items (flush succeeds), chunk 2 = 1 item (flush throws).
    const items = Array.from({ length: 129 }, (_, i) => ({
      type: 'message',
      data: { id: `msg_${i}` },
    }));
    const body = JSON.stringify({ data: items });
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_partial/ses_partial/partial',
              kiloUserId: 'usr_partial',
              sessionId: 'ses_partial',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            attempts: 2,
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    // First chunk carried the full 128 items and committed.
    const firstChunkItems = (ingest.mock.calls[0] as unknown[])[0];
    expect(firstChunkItems).toHaveLength(128);
    // Its metadata change was flushed to Postgres despite the later failure.
    expect(transaction).toHaveBeenCalledTimes(1);
    // The message is retried and the staging object is preserved for reprocessing.
    expect(retry).toHaveBeenCalledWith({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
    expect(ack).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it('keeps the staged object when the last attempt fails so a dead-lettered message can be replayed', async () => {
    const ingest = vi.fn(async () => {
      throw new Error('Durable Object is overloaded.');
    });
    mockIngestWithR2(ingest);

    const transaction = vi.fn(async () => null);
    const limit = vi.fn(async () => [{ session_id: 'ses_last_attempt' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn(() => ({ from }));
    vi.mocked(getWorkerDb).mockReturnValue({ select, transaction } as never);

    const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_1' } }] });
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_last_attempt/ses_last_attempt/last_attempt',
              kiloUserId: 'usr_last_attempt',
              sessionId: 'ses_last_attempt',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            // Past the consumer's configured retry cap: the delivery that
            // dead-letters the message.
            attempts: 11,
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(deleteObject).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledWith({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
    expect(ack).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it.each([
    {
      label: 'another user key',
      r2Key: 'ingest/usr_victim/ses_attacker/req_1',
      kiloUserId: 'usr_attacker',
      sessionId: 'ses_attacker',
    },
    {
      label: 'another session key',
      r2Key: 'ingest/usr_attacker/ses_victim/req_1',
      kiloUserId: 'usr_attacker',
      sessionId: 'ses_attacker',
    },
    {
      label: 'items prefix instead of ingest prefix',
      r2Key: 'items/usr_attacker/ses_attacker/message/msg_1/1',
      kiloUserId: 'usr_attacker',
      sessionId: 'ses_attacker',
    },
    {
      label: 'nested path segment',
      r2Key: 'ingest/usr_attacker/ses_attacker/nested/req_1',
      kiloUserId: 'usr_attacker',
      sessionId: 'ses_attacker',
    },
    {
      label: 'dot-dot traversal segment',
      r2Key: 'ingest/usr_attacker/ses_attacker/..',
      kiloUserId: 'usr_attacker',
      sessionId: 'ses_attacker',
    },
    {
      label: 'dot-dot traversal inside slash user id',
      r2Key: 'ingest/oauth/../usr_victim/ses_attacker/req_1',
      kiloUserId: 'oauth/../usr_victim',
      sessionId: 'ses_attacker',
    },
    {
      label: 'leading slash in user id',
      r2Key: 'ingest//oauth/google:1/ses_attacker/req_1',
      kiloUserId: '/oauth/google:1',
      sessionId: 'ses_attacker',
    },
    {
      label: 'trailing slash in user id',
      r2Key: 'ingest/oauth/google:1//ses_attacker/req_1',
      kiloUserId: 'oauth/google:1/',
      sessionId: 'ses_attacker',
    },
    {
      label: 'double slash in user id',
      r2Key: 'ingest/oauth//google:1/ses_attacker/req_1',
      kiloUserId: 'oauth//google:1',
      sessionId: 'ses_attacker',
    },
    {
      label: 'backslash in user id',
      r2Key: 'ingest/oauth\\google:1/ses_attacker/req_1',
      kiloUserId: 'oauth\\google:1',
      sessionId: 'ses_attacker',
    },
    {
      label: 'control char in request id',
      r2Key: 'ingest/oauth/google:1/ses_attacker/req\u0001',
      kiloUserId: 'oauth/google:1',
      sessionId: 'ses_attacker',
    },
    {
      label: 'oauth user key pointing to another session',
      r2Key: 'ingest/oauth/google:100000000000000000003/other-session/req_1',
      kiloUserId: 'oauth/google:100000000000000000003',
      sessionId: 'ses_oauth',
    },
  ])('rejects a queue message whose r2Key does not bind to its identity ($label)', async sample => {
    const getObject = vi.fn();
    const deleteObject = vi.fn();
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: { get: getObject, delete: deleteObject },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await queue(
        {
          messages: [
            {
              body: {
                r2Key: sample.r2Key,
                kiloUserId: sample.kiloUserId,
                sessionId: sample.sessionId,
                ingestVersion: 1,
                ingestedAt: 1,
              },
              ack,
              retry,
            },
            {
              body: encodeIngestQueueMessage({
                r2Key: sample.r2Key,
                kiloUserId: sample.kiloUserId,
                sessionId: sample.sessionId,
                ingestVersion: 1,
                ingestedAt: 1,
                expectedOrganizationId: null,
              }),
              ack,
              retry,
            },
          ],
        } as never,
        env,
        { waitUntil: vi.fn() } as unknown as ExecutionContext
      );
    } finally {
      errorSpy.mockRestore();
    }

    expect(ack).toHaveBeenCalledTimes(2);
    expect(retry).not.toHaveBeenCalled();
    expect(getObject).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'legacy envelope', expectedOrganizationId: undefined },
    { label: 'scoped envelope', expectedOrganizationId: null },
  ])(
    'accepts slash-containing OAuth user IDs in staged ingest keys ($label)',
    async ({ expectedOrganizationId }) => {
      const kiloUserId = 'oauth/google:100000000000000000003';
      const sessionId = 'ses_oauth_slash_user';
      const r2Key = `ingest/${kiloUserId}/${sessionId}/req_oauth_1`;
      const ingest = vi.fn(async () => ({ accepted: true, changes: [] }));
      mockIngestWithR2(ingest);
      vi.mocked(getSessionIngestDO).mockReturnValue({
        ingest,
        ingestScoped: ingest,
        stageR2Object: async () => true,
        abandonPendingPersonalDiff: async () => {},
        releaseReplayableDiffObjects: async () => {},
      } as never);
      const limit = vi.fn(async () => [{ session_id: sessionId }]);
      const where = vi.fn(() => ({ limit }));
      const from = vi.fn(() => ({ where }));
      vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);
      if (expectedOrganizationId !== undefined) {
        sessionAccess.resolve.mockResolvedValueOnce({ kiloSessionId: sessionId } as never);
      }

      const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_oauth' } }] });
      const getObject = vi.fn(async () => new Response(body));
      const deleteObject = vi.fn(async () => undefined);
      const env = {
        HYPERDRIVE: { connectionString: 'postgres://unused' },
        SESSION_INGEST_R2: {
          get: getObject,
          put: vi.fn(async () => undefined),
          delete: deleteObject,
        },
      } as never;
      const ack = vi.fn();
      const retry = vi.fn();

      await queue(
        {
          messages: [
            {
              body: encodeIngestQueueMessage({
                r2Key,
                kiloUserId,
                sessionId,
                ingestVersion: 1,
                ingestedAt: 123,
                ...(expectedOrganizationId !== undefined && { expectedOrganizationId }),
              }),
              ack,
              retry,
            },
          ],
        } as never,
        env,
        { waitUntil: vi.fn() } as unknown as ExecutionContext
      );

      expect(getObject).toHaveBeenCalledExactlyOnceWith(r2Key);
      expect(ingest).toHaveBeenCalledTimes(1);
      expect(deleteObject).toHaveBeenCalledExactlyOnceWith(r2Key);
      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
    }
  );
});

describe('trace context propagation in the queue', () => {
  const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
  const PARENT_ID = '00f067aa0ba902b7';
  const TRACEPARENT = `00-${TRACE_ID}-${PARENT_ID}-01`;
  const TRACESTATE = 'kilo=test';
  const SECOND_TRACE_ID = '5bf92f3577b34da6a3ce929d0e0e4736';
  const SECOND_TRACEPARENT = `00-${SECOND_TRACE_ID}-${PARENT_ID}-01`;

  const validBody = '{"data":[{"type":"message","data":{"id":"msg_1"}}]}';

  function baseMessage(sessionId = 'ses_trace') {
    return {
      r2Key: `ingest/usr_trace/${sessionId}/req_trace`,
      kiloUserId: 'usr_trace',
      sessionId,
      ingestVersion: 1,
      ingestedAt: 456,
    };
  }

  function setupSuccessQueue(body = validBody, sessionId = 'ses_trace') {
    const ingest = vi.fn(async () => ({ accepted: true, changes: [] }));
    vi.mocked(getSessionIngestDO).mockReturnValue({
      ingest,
      ingestScoped: ingest,
      stageR2Object: async () => true,
      abandonPendingPersonalDiff: async () => {},
      releaseReplayableDiffObjects: async () => {},
    } as never);
    const limit = vi.fn(async () => [{ session_id: sessionId }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    vi.mocked(getWorkerDb).mockReturnValue({ select: vi.fn(() => ({ from })) } as never);
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    return { env, ingest, deleteObject };
  }

  it('logs the validated trace id on success without logging tracestate', async () => {
    const { env } = setupSuccessQueue();
    const ack = vi.fn();
    const retry = vi.fn();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await queue(
        {
          messages: [
            {
              body: encodeIngestQueueMessage({
                ...baseMessage(),
                trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
              }),
              ack,
              retry,
            },
          ],
        } as never,
        env,
        { waitUntil: vi.fn() } as unknown as ExecutionContext
      );

      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      const processed = log.mock.calls
        .map(([entry]) => entry as Record<string, unknown>)
        .find(entry => entry?.['event'] === 'session_ingest_queue_processed');
      expect(processed).toMatchObject({ traceId: TRACE_ID });
      expect(JSON.stringify(log.mock.calls)).not.toContain(TRACESTATE);
    } finally {
      log.mockRestore();
    }
  });

  it('accepts a scoped message carrying trace context and keeps it nested on the wire', async () => {
    const { env, ingest } = setupSuccessQueue();
    sessionAccess.resolve.mockResolvedValueOnce({ kiloSessionId: 'ses_trace' } as never);
    const ack = vi.fn();
    const retry = vi.fn();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const encoded = encodeIngestQueueMessage({
      ...baseMessage(),
      expectedOrganizationId: null,
      trace_context: { traceparent: TRACEPARENT },
    });

    try {
      expect(encoded).toEqual({
        scopedUploadV1: expect.objectContaining({
          trace_context: { traceparent: TRACEPARENT },
        }),
      });
      await queue({ messages: [{ body: encoded, ack, retry }] } as never, env, {
        waitUntil: vi.fn(),
      } as unknown as ExecutionContext);

      expect(ack).toHaveBeenCalledOnce();
      expect(ingest).toHaveBeenCalledTimes(1);
      const processed = log.mock.calls
        .map(([entry]) => entry as Record<string, unknown>)
        .find(entry => entry?.['event'] === 'session_ingest_queue_processed');
      expect(processed).toMatchObject({ traceId: TRACE_ID });
    } finally {
      log.mockRestore();
    }
  });

  it('accepts an old message without a carrier and logs no trace id', async () => {
    const { env } = setupSuccessQueue();
    const ack = vi.fn();
    const retry = vi.fn();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await queue({ messages: [{ body: baseMessage(), ack, retry }] } as never, env, {
        waitUntil: vi.fn(),
      } as unknown as ExecutionContext);

      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      const processed = log.mock.calls
        .map(([entry]) => entry as Record<string, unknown>)
        .find(entry => entry?.['event'] === 'session_ingest_queue_processed');
      expect(processed).not.toHaveProperty('traceId');
    } finally {
      log.mockRestore();
    }
  });

  it('emits the validated trace id on retry failure logs and keeps the retry behavior', async () => {
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: { get: vi.fn(async () => null) },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await queue(
        {
          messages: [
            {
              body: {
                ...baseMessage(),
                trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
              },
              ack,
              retry,
            },
          ],
        } as never,
        env,
        { waitUntil: vi.fn() } as unknown as ExecutionContext
      );

      expect(ack).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledWith({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
      const failure = error.mock.calls.find(
        ([message]) => message === 'Queue message processing failed, will retry'
      )?.[1] as Record<string, unknown> | undefined;
      expect(failure).toMatchObject({ traceId: TRACE_ID });
      expect(JSON.stringify(error.mock.calls)).not.toContain(TRACESTATE);
    } finally {
      error.mockRestore();
    }
  });

  it.each([
    [
      'malformed traceparent',
      { traceparent: `ff-${TRACE_ID}-${PARENT_ID}-01`, tracestate: TRACESTATE },
      false,
    ],
    ['oversized tracestate', { traceparent: TRACEPARENT, tracestate: 'k'.repeat(513) }, true],
  ] as const)(
    'discards invalid trace metadata without changing processing (%s)',
    async (_name, carrier, keepsTraceId) => {
      const env = {
        HYPERDRIVE: { connectionString: 'postgres://unused' },
        SESSION_INGEST_R2: { get: vi.fn(async () => null) },
      } as never;
      const ack = vi.fn();
      const retry = vi.fn();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await queue(
          {
            messages: [
              {
                body: { ...baseMessage(), trace_context: carrier },
                ack,
                retry,
              },
            ],
          } as never,
          env,
          { waitUntil: vi.fn() } as unknown as ExecutionContext
        );

        expect(ack).not.toHaveBeenCalled();
        expect(retry).toHaveBeenCalledWith({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
        const failure = error.mock.calls.find(
          ([message]) => message === 'Queue message processing failed, will retry'
        )?.[1] as Record<string, unknown>;
        if (keepsTraceId) expect(failure).toMatchObject({ traceId: TRACE_ID });
        else expect(failure).not.toHaveProperty('traceId');
        expect(JSON.stringify(error.mock.calls)).not.toContain(TRACESTATE);
        expect(JSON.stringify(error.mock.calls)).not.toContain('k'.repeat(513));
      } finally {
        error.mockRestore();
      }
    }
  );

  it('correlates a malformed payload log with the validated trace id and still acknowledges', async () => {
    const { env, deleteObject } = setupSuccessQueue('{"data":[broken');
    const ack = vi.fn();
    const retry = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await queue(
        {
          messages: [
            {
              body: encodeIngestQueueMessage({
                ...baseMessage(),
                trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
              }),
              ack,
              retry,
              attempts: 1,
            },
          ],
        } as never,
        env,
        { waitUntil: vi.fn() } as unknown as ExecutionContext
      );

      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      expect(deleteObject).toHaveBeenCalledWith(baseMessage().r2Key);
      const failure = error.mock.calls.find(
        ([message]) => message === 'Staged ingest object is not parseable JSON'
      )?.[1] as Record<string, unknown> | undefined;
      expect(failure).toMatchObject({ traceId: TRACE_ID });
      expect(JSON.stringify(error.mock.calls)).not.toContain(TRACESTATE);
    } finally {
      error.mockRestore();
    }
  });

  it('keeps trace context isolated between messages in one batch', async () => {
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: { get: vi.fn(async () => null) },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = {
      ...baseMessage('ses_trace_first'),
      r2Key: 'ingest/usr_trace/ses_trace_first/req_first',
      trace_context: { traceparent: TRACEPARENT },
    };
    const second = {
      ...baseMessage('ses_trace_second'),
      r2Key: 'ingest/usr_trace/ses_trace_second/req_second',
      trace_context: { traceparent: SECOND_TRACEPARENT },
    };
    try {
      await queue(
        {
          messages: [
            { body: first, ack, retry },
            { body: second, ack, retry },
          ],
        } as never,
        env,
        { waitUntil: vi.fn() } as unknown as ExecutionContext
      );

      const failures = error.mock.calls
        .filter(([message]) => message === 'Queue message processing failed, will retry')
        .map(([, fields]) => fields as Record<string, unknown>);
      expect(failures.find(fields => fields?.['r2Key'] === first.r2Key)).toMatchObject({
        traceId: TRACE_ID,
      });
      const secondFailure = failures.find(fields => fields?.['r2Key'] === second.r2Key);
      expect(secondFailure).toMatchObject({ traceId: SECOND_TRACE_ID });
      expect(secondFailure?.['traceId']).not.toBe(TRACE_ID);
      expect(retry).toHaveBeenCalledTimes(2);
    } finally {
      error.mockRestore();
    }
  });
});

describe('computeSessionMetadataUpdates', () => {
  const fixedNow = () => '2026-05-05T00:00:00.000Z';

  it('normalizes gitUrl to the canonical form before persisting', () => {
    const updates = computeSessionMetadataUpdates(
      new Map([['gitUrl', 'https://GitHub.com/ACME/Widgets.git']]),
      fixedNow
    );
    expect(updates.git_url).toBe('https://github.com/acme/widgets');
  });

  it('collapses scp-style and ssh:// URLs to the same normalized form as https', () => {
    const fromScp = computeSessionMetadataUpdates(
      new Map([['gitUrl', 'git@github.com:acme/widgets.git']]),
      fixedNow
    );
    const fromSsh = computeSessionMetadataUpdates(
      new Map([['gitUrl', 'ssh://git@github.com/acme/widgets.git']]),
      fixedNow
    );
    const fromHttps = computeSessionMetadataUpdates(
      new Map([['gitUrl', 'https://github.com/acme/widgets']]),
      fixedNow
    );
    expect(fromScp.git_url).toBe('https://github.com/acme/widgets');
    expect(fromSsh.git_url).toBe(fromScp.git_url);
    expect(fromHttps.git_url).toBe(fromScp.git_url);
  });

  it('writes null git_url when the ingest cleared the field', () => {
    const updates = computeSessionMetadataUpdates(new Map([['gitUrl', null]]), fixedNow);
    expect(updates.git_url).toBeNull();
  });

  it('does not set git_url when the change does not include it', () => {
    const updates = computeSessionMetadataUpdates(
      new Map([
        ['gitBranch', 'feature/x'],
        ['title', 'hello'],
      ]),
      fixedNow
    );
    expect('git_url' in updates).toBe(false);
    expect(updates.git_branch).toBe('feature/x');
    expect(updates.title).toBe('hello');
  });

  it('stamps status_updated_at when status changes', () => {
    const updates = computeSessionMetadataUpdates(new Map([['status', 'running']]), fixedNow);
    expect(updates.status).toBe('running');
    expect(updates.status_updated_at).toBe('2026-05-05T00:00:00.000Z');
  });

  it('ignores a null "platform" change (creation value stays sticky)', () => {
    const updates = computeSessionMetadataUpdates(new Map([['platform', null]]), fixedNow);
    expect('created_on_platform' in updates).toBe(false);
  });
});

describe('queue session_pr_link', () => {
  function runPrLinkQueue(params: {
    stagedItem: unknown;
    ingestChanges: Array<{ name: string; value: string | null }>;
  }) {
    const ingest = vi.fn(async () => ({ changes: params.ingestChanges }));
    mockIngestWithR2(ingest);
    const transaction = vi.fn(async () => null);
    const limit = vi.fn(async () => [{ session_id: 'ses_prlink' }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn(() => ({ from }));
    vi.mocked(getWorkerDb).mockReturnValue({ select, transaction } as never);

    const body = JSON.stringify({ data: [params.stagedItem] });
    const deleteObject = vi.fn(async () => undefined);
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    return { ingest, transaction, deleteObject, ack, retry, env };
  }

  async function executePrLinkQueue(setup: ReturnType<typeof runPrLinkQueue>) {
    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_prlink/ses_prlink/prlink',
              kiloUserId: 'usr_prlink',
              sessionId: 'ses_prlink',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack: setup.ack,
            retry: setup.retry,
          },
        ],
      } as never,
      setup.env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );
  }

  it('passes a set item through unchanged and flushes its metadata', async () => {
    const item = {
      type: 'session_pr_link',
      data: { platform: 'github', prUrl: 'https://github.com/acme/widgets/pull/42', prNumber: 42 },
    };
    const setup = runPrLinkQueue({
      stagedItem: item,
      ingestChanges: [
        { name: 'prPlatform', value: 'github' },
        { name: 'prUrl', value: 'https://github.com/acme/widgets/pull/42' },
        { name: 'prNumber', value: '42' },
      ],
    });

    await executePrLinkQueue(setup);

    expect(setup.ingest).toHaveBeenCalledWith(
      [item],
      'usr_prlink',
      'ses_prlink',
      1,
      1,
      undefined,
      undefined
    );
    expect(setup.transaction).toHaveBeenCalledTimes(1);
    expect(setup.deleteObject).toHaveBeenCalledWith('ingest/usr_prlink/ses_prlink/prlink');
    expect(setup.ack).toHaveBeenCalledTimes(1);
    expect(setup.retry).not.toHaveBeenCalled();
  });

  it('passes a clear item through unchanged and flushes its metadata', async () => {
    const item = {
      type: 'session_pr_link',
      data: { platform: null, prUrl: null, prNumber: null },
    };
    const setup = runPrLinkQueue({
      stagedItem: item,
      ingestChanges: [
        { name: 'prPlatform', value: null },
        { name: 'prUrl', value: null },
        { name: 'prNumber', value: null },
      ],
    });

    await executePrLinkQueue(setup);

    expect(setup.ingest).toHaveBeenCalledWith(
      [item],
      'usr_prlink',
      'ses_prlink',
      1,
      1,
      undefined,
      undefined
    );
    expect(setup.transaction).toHaveBeenCalledTimes(1);
    expect(setup.deleteObject).toHaveBeenCalledWith('ingest/usr_prlink/ses_prlink/prlink');
    expect(setup.ack).toHaveBeenCalledTimes(1);
    expect(setup.retry).not.toHaveBeenCalled();
  });
});

describe('queue organization changes', () => {
  it('invalidates cached session access after persisting organization scope', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const persistedSession = {
      session_id: sessionId,
      created_at: '2026-05-05T00:00:00.000Z',
      updated_at: '2026-05-05T00:00:01.000Z',
      title: null,
      created_on_platform: null,
      organization_id: organizationId,
      git_url: null,
      git_branch: null,
      parent_session_id: null,
      status: null,
      status_updated_at: null,
    };
    // loadSession → retirement fence → metadata lock → membership → read-back.
    const selectResults: unknown[][] = [
      [{ session_id: sessionId }],
      [],
      [
        {
          status: null,
          statusUpdatedAt: null,
          parentSessionId: null,
          cloudAgentSessionId: null,
          cloudAgentSessionScopeId: null,
          organizationId: null,
        },
      ],
      [{ id: 'mem_1' }],
      [persistedSession],
    ];
    const selectResult = vi.fn(async () => selectResults.shift() ?? []);
    const select = {
      from: vi.fn(() => select),
      leftJoin: vi.fn(() => select),
      // hasOrganizationAccess joins memberships → organizations (deleted_at IS NULL).
      innerJoin: vi.fn(() => select),
      where: vi.fn(() => select),
      limit: vi.fn(() => select),
      for: vi.fn(() => select),
      then: vi.fn((resolve: (value: unknown) => unknown) => resolve(selectResult())),
    };
    const update = {
      set: vi.fn(() => update),
      where: vi.fn(() => update),
      returning: vi.fn(async () => [persistedSession]),
      then: vi.fn((resolve: (value: undefined) => unknown) => resolve(undefined)),
    };
    const dbRef: Record<string, unknown> = {};
    const db = {
      select: vi.fn(() => select),
      update: vi.fn(() => update),
      execute: vi.fn(async () => undefined),
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(dbRef)),
    } as unknown as ReturnType<typeof getWorkerDb>;
    Object.assign(dbRef, db);
    vi.mocked(getWorkerDb).mockReturnValue(db);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      ingest: vi.fn(async () => ({ changes: [{ name: 'orgId', value: organizationId }] })),
      abandonPendingPersonalDiff: async () => {},
    } as never);
    const remove = vi.fn(async () => undefined);
    vi.mocked(getSessionAccessCacheDO).mockReturnValue({ remove } as never);

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            JSON.stringify({
              data: [
                { type: 'kilo_meta', data: { platform: 'cloud-agent-web', orgId: organizationId } },
              ],
            })
          )
        );
        controller.close();
      },
    });
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://test' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => ({ body })),
        delete: vi.fn(async () => undefined),
        put: vi.fn(async () => undefined),
      },
    } as never;
    const ack = vi.fn();

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: `ingest/usr_test/${sessionId}/org-change`,
              kiloUserId: 'usr_test',
              sessionId,
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry: vi.fn(),
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(ack).toHaveBeenCalledTimes(1);
    expect(getSessionAccessCacheDO).toHaveBeenCalledWith(env, { kiloUserId: 'usr_test' });
    expect(remove).toHaveBeenCalledWith(sessionId);
  });

  it('drops a legacy queued upload for an organization session when effective access is revoked', async () => {
    const sessionId = 'ses_legacy_revoked_1';
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const sessionRow = {
      session_id: sessionId,
      parent_session_id: null,
      created_on_platform: null,
      organization_id: organizationId,
    };
    const createQuery = (result: unknown[]) => {
      const membershipQuery = {
        from: vi.fn(),
        leftJoin: vi.fn(),
        where: vi.fn(),
        limit: vi.fn(async () => [{ directRole: null, inheritedRole: null }]),
      };
      membershipQuery.from.mockReturnValue(membershipQuery);
      membershipQuery.leftJoin.mockReturnValue(membershipQuery);
      membershipQuery.where.mockReturnValue(membershipQuery);
      const query = {
        from: vi.fn(),
        leftJoin: vi.fn(() => membershipQuery),
        innerJoin: vi.fn(),
        where: vi.fn(),
        limit: vi.fn(async () => result),
      };
      query.from.mockReturnValue(query);
      query.innerJoin.mockReturnValue(query);
      query.where.mockReturnValue(query);
      return query;
    };
    const db = { select: vi.fn(() => createQuery([sessionRow])) };
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const ingest = vi.fn(async () => ({ accepted: true, changes: [] }));
    vi.mocked(getSessionIngestDO).mockReturnValue({
      ingest,
      ingestScoped: ingest,
      abandonPendingPersonalDiff: async () => {},
      releaseReplayableDiffObjects: async () => {},
    } as never);
    const deleteObject = vi.fn(async () => undefined);
    const body = JSON.stringify({ data: [{ type: 'message', data: { id: 'msg_legacy' } }] });
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://test' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: deleteObject,
      },
    } as never;
    const ack = vi.fn();
    const retry = vi.fn();

    await queue(
      {
        messages: [
          {
            body: encodeIngestQueueMessage({
              r2Key: `ingest/usr_test/${sessionId}/legacy`,
              kiloUserId: 'usr_test',
              sessionId,
              ingestVersion: 1,
              ingestedAt: 1,
            }),
            ack,
            retry,
          },
        ],
      } as never,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext
    );

    expect(ingest).not.toHaveBeenCalled();
    expect(recordClosedTurns).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(deleteObject).toHaveBeenCalledWith(`ingest/usr_test/${sessionId}/legacy`);
  });
});

describe('queue status notifications', () => {
  it('emits a status update using the locked pre-update status instead of the intake snapshot', async () => {
    vi.mocked(notifyUserSessionEvent).mockClear();
    const persistedSession = {
      session_id: 'ses_12345678901234567890123456',
      created_at: '2026-05-05T00:00:00.000Z',
      updated_at: '2026-05-05T00:00:01.000Z',
      title: null,
      created_on_platform: null,
      organization_id: null,
      git_url: null,
      git_branch: null,
      parent_session_id: null,
      status: 'idle',
      status_updated_at: '2026-05-05T00:00:01.000Z',
    };
    const selectResults: unknown[][] = [
      [{ session_id: persistedSession.session_id, status: 'idle' }],
      [
        {
          status: 'busy',
          statusUpdatedAt: '2026-05-05T00:00:00.000Z',
          parentSessionId: null,
          cloudAgentSessionId: null,
          cloudAgentSessionScopeId: null,
          organizationId: null,
        },
      ],
      [persistedSession],
    ];
    const selectResult = vi.fn(async () => selectResults.shift() ?? []);
    const select = {
      from: vi.fn(() => select),
      leftJoin: vi.fn(() => select),
      where: vi.fn(() => select),
      limit: vi.fn(() => select),
      for: vi.fn(() => select),
      then: vi.fn((resolve: (value: unknown) => unknown) => resolve(selectResult())),
    };
    const update = {
      set: vi.fn(() => update),
      where: vi.fn(() => update),
      returning: vi.fn(async () => [persistedSession]),
      then: vi.fn((resolve: (value: undefined) => unknown) => resolve(undefined)),
    };
    const dbRef: Record<string, unknown> = {};
    const db = {
      select: vi.fn(() => select),
      update: vi.fn(() => update),
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(dbRef)),
    } as unknown as ReturnType<typeof getWorkerDb>;
    Object.assign(dbRef, db);
    vi.mocked(getWorkerDb).mockReturnValue(db);
    vi.mocked(getSessionIngestDO).mockReturnValue({
      ingest: vi.fn(async () => ({ changes: [{ name: 'status', value: 'idle' }] })),
      abandonPendingPersonalDiff: async () => {},
    } as never);

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            JSON.stringify({ data: [{ type: 'session_status', data: { status: 'idle' } }] })
          )
        );
        controller.close();
      },
    });
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://test' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => ({ body })),
        delete: vi.fn(async () => undefined),
        put: vi.fn(async () => undefined),
      },
    } as never;
    const ack = vi.fn();
    const batch = {
      messages: [
        {
          body: {
            r2Key: `ingest/usr_test/${persistedSession.session_id}/status-change`,
            kiloUserId: 'usr_test',
            sessionId: persistedSession.session_id,
            ingestVersion: 1,
            ingestedAt: 1,
          },
          ack,
          retry: vi.fn(),
        },
      ],
    } as never;
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

    await queue(batch, env, ctx);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(notifyUserSessionEvent).toHaveBeenCalledWith(
      env,
      'usr_test',
      expect.objectContaining({
        type: 'session.status.updated',
        data: expect.objectContaining({ previousStatus: 'busy', status: 'idle' }),
      }),
      ctx
    );
  });
});

describe('remote session attention notifications', () => {
  const attentionSignal = { signalId: 'msg_1', kind: 'completed', messageExcerpt: 'All done' };

  function setUpAttentionTest(params: {
    sessionRow: { parent_session_id: string | null; created_on_platform?: string | null };
    activeCliSession?: boolean;
    ingest?: ReturnType<typeof vi.fn>;
    stagedItems?: unknown[];
  }) {
    const ingest =
      params.ingest ?? vi.fn(async () => ({ changes: [], attentionSignals: [attentionSignal] }));
    mockIngestWithR2(ingest);

    // A single session lookup serves both the deleted-session guard and push eligibility.
    const limit = vi.fn(async () => [{ session_id: 'ses_remote', ...params.sessionRow }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn(() => ({ from }));
    vi.mocked(getWorkerDb).mockReturnValue({ select } as never);

    const hasActiveCliSession = vi.fn(async () => params.activeCliSession ?? true);
    vi.mocked(getUserConnectionDO).mockReturnValue({
      hasActiveCliSession,
    } as never);

    const sendCloudAgentSessionNotification = vi.fn(async () => ({ dispatched: true }));
    const body = JSON.stringify({
      data: params.stagedItems ?? [{ type: 'message', data: { id: 'msg_1' } }],
    });
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: vi.fn(async () => undefined),
      },
      NOTIFICATIONS: { sendCloudAgentSessionNotification },
    } as never;

    return {
      env,
      ingest,
      hasActiveCliSession,
      sendCloudAgentSessionNotification,
    };
  }

  async function runAttentionQueue(env: unknown) {
    const ack = vi.fn();
    const retry = vi.fn();
    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: vi.fn((p: Promise<unknown>) => waitUntilPromises.push(p)),
    } as unknown as ExecutionContext;

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_remote/ses_remote/attention',
              kiloUserId: 'usr_remote',
              sessionId: 'ses_remote',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env as never,
      ctx
    );
    await Promise.all(waitUntilPromises);

    return { ack, retry };
  }

  it('dispatches a push notification for an active ordinary remote CLI root session', async () => {
    const { env, hasActiveCliSession, sendCloudAgentSessionNotification } = setUpAttentionTest({
      sessionRow: { parent_session_id: null, created_on_platform: 'cli' },
      activeCliSession: true,
    });

    const { ack } = await runAttentionQueue(env);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(hasActiveCliSession).toHaveBeenCalledWith('ses_remote');
    expect(sendCloudAgentSessionNotification).toHaveBeenCalledWith({
      userId: 'usr_remote',
      cliSessionId: 'ses_remote',
      executionId: 'remote:msg_1',
      status: 'completed',
      body: 'All done',
      suppressIfViewingSession: true,
      category: 'status',
    });
  });

  it('suppresses the push when no active CLI owns the root session', async () => {
    const { env, hasActiveCliSession, sendCloudAgentSessionNotification } = setUpAttentionTest({
      sessionRow: { parent_session_id: null },
      activeCliSession: false,
    });

    await runAttentionQueue(env);

    expect(hasActiveCliSession).toHaveBeenCalledWith('ses_remote');
    expect(sendCloudAgentSessionNotification).not.toHaveBeenCalled();
  });

  it('suppresses cloud-agent-web completed signals before checking active CLI state', async () => {
    const { env, hasActiveCliSession, sendCloudAgentSessionNotification } = setUpAttentionTest({
      sessionRow: { parent_session_id: null, created_on_platform: 'cloud-agent-web' },
      activeCliSession: true,
    });

    await runAttentionQueue(env);

    expect(hasActiveCliSession).not.toHaveBeenCalled();
    expect(sendCloudAgentSessionNotification).not.toHaveBeenCalled();
  });

  it('suppresses the push for a child session', async () => {
    const { env, sendCloudAgentSessionNotification } = setUpAttentionTest({
      sessionRow: { parent_session_id: 'ses_parent' },
    });

    await runAttentionQueue(env);

    expect(sendCloudAgentSessionNotification).not.toHaveBeenCalled();
  });

  it('suppresses the push when the current payload identifies a child session', async () => {
    const ingest = vi.fn(async () => ({
      changes: [{ name: 'parentId', value: 'ses_parent' }],
      attentionSignals: [attentionSignal],
    }));
    const { env, hasActiveCliSession, sendCloudAgentSessionNotification } = setUpAttentionTest({
      sessionRow: { parent_session_id: null },
      ingest,
    });

    await runAttentionQueue(env);

    expect(hasActiveCliSession).not.toHaveBeenCalled();
    expect(sendCloudAgentSessionNotification).not.toHaveBeenCalled();
  });

  it('keeps notification failures non-fatal after the ingest succeeds', async () => {
    const { env, sendCloudAgentSessionNotification } = setUpAttentionTest({
      sessionRow: { parent_session_id: null },
    });
    sendCloudAgentSessionNotification.mockRejectedValue(new Error('Notifications unavailable'));

    const { ack, retry } = await runAttentionQueue(env);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
  });

  it.skip('dispatches signals collected from earlier chunks when a later chunk fails', async () => {
    // 129 items force a mid-stream flush at the 128-item chunk cap; the leftover item
    // flushes at the end as a second DO call. The first call commits and reports a
    // signal, the second fails — the signal must still be dispatched because the retry
    // will not re-emit the already-persisted status transition.
    let ingestCalls = 0;
    const ingest = vi.fn(async () => {
      ingestCalls += 1;
      if (ingestCalls > 1) throw new Error('DO unavailable');
      return { changes: [], attentionSignals: [attentionSignal] };
    });
    const stagedItems = Array.from({ length: 129 }, (_, i) => ({
      type: 'message',
      data: { id: `msg_${i}` },
    }));
    const { env, sendCloudAgentSessionNotification } = setUpAttentionTest({
      sessionRow: { parent_session_id: null },
      ingest,
      stagedItems,
    });

    const { ack, retry } = await runAttentionQueue(env);

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(sendCloudAgentSessionNotification).toHaveBeenCalledTimes(1);
  });
});

describe('agent_notification attention signals', () => {
  type AgentNotificationItem = {
    type: 'agent_notification';
    data: { id: string; message: string };
  };

  function setUpAgentNotificationTest(params: {
    sessionRow: { parent_session_id: string | null };
    ingest?: ReturnType<typeof vi.fn>;
    stagedItems?: unknown[];
    sendAgentSessionNotification?: ReturnType<typeof vi.fn>;
    sendCloudAgentSessionNotification?: ReturnType<typeof vi.fn>;
    hasActiveCliSession?: ReturnType<typeof vi.fn>;
  }) {
    const defaultIngest = vi.fn(async (items: unknown[]) => ({
      changes: [],
      attentionSignals: items
        .filter(
          (item): item is AgentNotificationItem =>
            typeof item === 'object' &&
            item !== null &&
            (item as { type?: string }).type === 'agent_notification'
        )
        .map(item => ({
          kind: 'agent_notification' as const,
          notificationId: item.data.id,
          message: item.data.message,
        })),
    }));
    const ingest = params.ingest ?? defaultIngest;
    const markAgentNotificationDispatched = vi.fn();
    vi.mocked(getSessionIngestDO).mockReturnValue({
      ingest,
      markAgentNotificationDispatched,
      abandonPendingPersonalDiff: async () => {},
    } as never);

    const limit = vi.fn(async () => [{ session_id: 'ses_agent', ...params.sessionRow }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn(() => ({ from }));
    vi.mocked(getWorkerDb).mockReturnValue({ select } as never);

    const sendAgentSessionNotification =
      params.sendAgentSessionNotification ?? vi.fn(async () => ({ dispatched: true }));
    const sendCloudAgentSessionNotification =
      params.sendCloudAgentSessionNotification ?? vi.fn(async () => ({ dispatched: true }));
    const body = JSON.stringify({ data: params.stagedItems ?? [] });
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        get: vi.fn(async () => new Response(body)),
        put: vi.fn(async () => undefined),
        delete: vi.fn(async () => undefined),
      },
      NOTIFICATIONS: { sendAgentSessionNotification, sendCloudAgentSessionNotification },
    } as never;

    const hasActiveCliSession = params.hasActiveCliSession ?? vi.fn(async () => true);
    vi.mocked(getUserConnectionDO).mockReturnValue({
      hasActiveCliSession,
    } as never);

    return {
      env,
      ingest,
      markAgentNotificationDispatched,
      sendAgentSessionNotification,
      sendCloudAgentSessionNotification,
      hasActiveCliSession,
    };
  }

  async function runAgentNotificationQueue(env: unknown) {
    const ack = vi.fn();
    const retry = vi.fn();
    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: vi.fn((p: Promise<unknown>) => waitUntilPromises.push(p)),
    } as unknown as ExecutionContext;

    await queue(
      {
        messages: [
          {
            body: {
              r2Key: 'ingest/usr_agent/ses_agent/agent-notification',
              kiloUserId: 'usr_agent',
              sessionId: 'ses_agent',
              ingestVersion: 1,
              ingestedAt: 1,
            },
            ack,
            retry,
          },
        ],
      } as never,
      env as never,
      ctx
    );
    await Promise.all(waitUntilPromises);

    return { ack, retry };
  }

  it('dispatches a valid agent_notification and marks it dispatched', async () => {
    const { env, markAgentNotificationDispatched, sendAgentSessionNotification } =
      setUpAgentNotificationTest({
        sessionRow: { parent_session_id: null },
        stagedItems: [
          { type: 'agent_notification', data: { id: 'note_1', message: 'Build done' } },
        ],
      });

    const { ack } = await runAgentNotificationQueue(env);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(sendAgentSessionNotification).toHaveBeenCalledWith({
      userId: 'usr_agent',
      cliSessionId: 'ses_agent',
      notificationId: 'note_1',
      message: 'Build done',
    });
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('note_1');
  });

  it('drops an invalid agent_notification item and still dispatches the valid one', async () => {
    const { env, sendAgentSessionNotification, markAgentNotificationDispatched, ingest } =
      setUpAgentNotificationTest({
        sessionRow: { parent_session_id: null },
        stagedItems: [
          { type: 'agent_notification', data: { id: 'note_bad', message: '' } },
          { type: 'agent_notification', data: { id: 'note_ok', message: 'OK' } },
        ],
      });

    const { ack } = await runAgentNotificationQueue(env);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(ingest).toHaveBeenCalledWith(
      [{ type: 'agent_notification', data: { id: 'note_ok', message: 'OK' } }],
      'usr_agent',
      'ses_agent',
      1,
      1,
      undefined,
      undefined
    );
    expect(sendAgentSessionNotification).toHaveBeenCalledTimes(1);
    expect(sendAgentSessionNotification).toHaveBeenCalledWith({
      userId: 'usr_agent',
      cliSessionId: 'ses_agent',
      notificationId: 'note_ok',
      message: 'OK',
    });
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('note_ok');
  });

  it('dispatches several distinct notifications in one batch', async () => {
    const { env, sendAgentSessionNotification, markAgentNotificationDispatched } =
      setUpAgentNotificationTest({
        sessionRow: { parent_session_id: null },
        stagedItems: [
          { type: 'agent_notification', data: { id: 'a', message: 'one' } },
          { type: 'agent_notification', data: { id: 'b', message: 'two' } },
          { type: 'agent_notification', data: { id: 'c', message: 'three' } },
        ],
      });

    const { ack } = await runAgentNotificationQueue(env);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(sendAgentSessionNotification).toHaveBeenCalledTimes(3);
    expect(markAgentNotificationDispatched).toHaveBeenCalledTimes(3);
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('a');
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('b');
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('c');
  });

  it('leaves the marker pending when the RPC throws', async () => {
    const sendAgentSessionNotification = vi.fn(async () => {
      throw new Error('Notifications service unreachable');
    });
    const { env, markAgentNotificationDispatched } = setUpAgentNotificationTest({
      sessionRow: { parent_session_id: null },
      stagedItems: [
        { type: 'agent_notification', data: { id: 'note_throw', message: 'Will fail' } },
      ],
      sendAgentSessionNotification,
    });

    const { ack, retry } = await runAgentNotificationQueue(env);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(sendAgentSessionNotification).toHaveBeenCalledTimes(1);
    expect(markAgentNotificationDispatched).not.toHaveBeenCalled();
  });

  it('marks the identity dispatched for an ineligible child session and skips the RPC', async () => {
    const { env, sendAgentSessionNotification, markAgentNotificationDispatched } =
      setUpAgentNotificationTest({
        sessionRow: { parent_session_id: 'ses_parent' },
        stagedItems: [
          { type: 'agent_notification', data: { id: 'note_child', message: 'Child session' } },
        ],
      });

    const { ack } = await runAgentNotificationQueue(env);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(sendAgentSessionNotification).not.toHaveBeenCalled();
    expect(markAgentNotificationDispatched).toHaveBeenCalledWith('note_child');
  });

  it('still dispatches legacy signals when the agent_notification RPC throws and leaves the agent identity pending', async () => {
    const sendAgentSessionNotification = vi.fn(async () => {
      throw new Error('Notifications service unreachable');
    });
    const ingest = vi.fn(async () => ({
      changes: [],
      attentionSignals: [
        { kind: 'completed', signalId: 'sig_1', messageExcerpt: 'All done' },
        { kind: 'agent_notification', notificationId: 'note_throw', message: 'Will fail' },
      ],
    }));
    const { env, sendCloudAgentSessionNotification, markAgentNotificationDispatched } =
      setUpAgentNotificationTest({
        sessionRow: { parent_session_id: null },
        stagedItems: [{ type: 'message', data: { id: 'msg_1' } }],
        ingest,
        sendAgentSessionNotification,
      });

    const { ack, retry } = await runAgentNotificationQueue(env);

    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(sendAgentSessionNotification).toHaveBeenCalledTimes(1);
    expect(sendCloudAgentSessionNotification).toHaveBeenCalledWith({
      userId: 'usr_agent',
      cliSessionId: 'ses_agent',
      executionId: 'remote:sig_1',
      status: 'completed',
      body: 'All done',
      suppressIfViewingSession: true,
      category: 'status',
    });
    expect(markAgentNotificationDispatched).not.toHaveBeenCalled();
  });
});
