import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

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

vi.mock('../dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(),
}));

vi.mock('../dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(),
}));

vi.mock('./metadata', () => ({
  applyMetadataChanges: vi.fn(),
}));

import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { handleDirectIngestRequest, type DirectIngestRequest } from './direct-ingest';
import { MAX_SINGLE_ITEM_BYTES, STAGING_MAX_BYTES } from '../util/ingest-limits';

const encoder = new TextEncoder();
const MIB = 1024 * 1024;

type StageObservation = { maxBytes: number | undefined; bytes: number };

// Every chunk is about 1 MiB, far below the 50 MiB per-item cap, so the total
// request size crosses only the whole-body staging ceiling.
const itemChunk = encoder.encode(
  `{"type":"message","data":{"id":"msg_item","content":"${'x'.repeat(MIB - 64)}"}},`
);

function multiItemBody(itemCount: number): {
  body: ReadableStream<Uint8Array>;
  totalBytes: number;
} {
  const prefix = encoder.encode('{"data":[');
  const suffix = encoder.encode('{"type":"message","data":{"id":"msg_last"}}]}');
  const totalBytes = prefix.byteLength + itemChunk.byteLength * itemCount + suffix.byteLength;
  let next = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next === 0) controller.enqueue(prefix);
      else if (next <= itemCount) controller.enqueue(itemChunk);
      else if (next === itemCount + 1) {
        controller.enqueue(suffix);
        controller.close();
      }
      next += 1;
    },
  });
  return { body, totalBytes };
}

function oversizedBody(): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(MIB).fill(0x78);
  const chunksNeeded = Math.floor(STAGING_MAX_BYTES / chunk.byteLength) + 1;
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= chunksNeeded) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
      sent += 1;
    },
  });
}

describe('direct ingest staging ceiling', () => {
  let observations: StageObservation[];
  let warn: MockInstance;
  let info: MockInstance;
  let queueSend: MockInstance;

  beforeEach(() => {
    observations = [];
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    info = vi.spyOn(console, 'info').mockImplementation(() => {});
    queueSend = vi.fn(async () => undefined);
    vi.mocked(getSessionIngestDO).mockImplementation(
      () =>
        ({
          stageBoundedR2Object: async (
            _params: unknown,
            body: ReadableStream<Uint8Array> | Uint8Array,
            maxBytes: number
          ) => {
            let bytes = 0;
            if (body instanceof Uint8Array) {
              bytes = body.byteLength;
              observations.push({ maxBytes, bytes });
              return bytes > maxBytes ? ('too_large' as const) : true;
            }
            const reader = body.getReader();
            try {
              while (true) {
                const result = await reader.read();
                if (result.done) break;
                bytes += result.value.byteLength;
                if (bytes > maxBytes) {
                  await reader.cancel();
                  observations.push({ maxBytes, bytes });
                  return 'too_large' as const;
                }
              }
            } finally {
              reader.releaseLock();
            }
            observations.push({ maxBytes, bytes });
            return true;
          },
        }) as never
    );
  });

  afterEach(() => {
    warn.mockRestore();
    info.mockRestore();
    vi.clearAllMocks();
  });

  function makeEnv() {
    return {
      DIRECT_INGEST_MAX_BYTES: String(4 * MIB),
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      SESSION_INGEST_R2: {
        put: vi.fn(),
        delete: vi.fn(async () => undefined),
      },
      INGEST_QUEUE: { send: queueSend },
    } as never;
  }

  function makeRequest(
    body: ReadableStream<Uint8Array>,
    contentLength: string | undefined
  ): DirectIngestRequest {
    return {
      env: makeEnv(),
      body,
      contentLength,
      kiloUserId: 'usr_test',
      sessionId: 'ses_12345678901234567890123456',
      ingestVersion: 1,
      ingestedAt: 1,
      ingestRequestId: 'req_1',
    };
  }

  it('admits a multi-item body above the per-item cap and within the staging ceiling', async () => {
    const itemCount = Math.ceil(MAX_SINGLE_ITEM_BYTES / itemChunk.byteLength) + 1;
    const { body, totalBytes } = multiItemBody(itemCount);
    expect(totalBytes).toBeGreaterThan(MAX_SINGLE_ITEM_BYTES);
    expect(totalBytes).toBeLessThanOrEqual(STAGING_MAX_BYTES);

    const result = await handleDirectIngestRequest(makeRequest(body, String(totalBytes)));

    expect(result).toEqual({ status: 200, body: { success: true } });
    expect(observations).toEqual([{ maxBytes: STAGING_MAX_BYTES, bytes: totalBytes }]);
    expect(queueSend).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'direct_ingest_legacy', reason: 'oversized_body' })
    );
    expect(warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'staging_budget_exceeded' })
    );
  });

  it('rejects a streamed body above the staging ceiling with staging_budget_exceeded', async () => {
    const result = await handleDirectIngestRequest(makeRequest(oversizedBody(), undefined));

    expect(result).toEqual({
      status: 413,
      body: { success: false, error: 'payload_too_large' },
    });
    expect(observations).toEqual([{ maxBytes: STAGING_MAX_BYTES, bytes: STAGING_MAX_BYTES + MIB }]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'direct_ingest_reject',
        reason: 'staging_budget_exceeded',
      })
    );
    expect(queueSend).not.toHaveBeenCalled();
  });

  it('keeps the per-item cap at 50 MiB independent of the 200 MiB staging ceiling', () => {
    expect(MAX_SINGLE_ITEM_BYTES).toBe(50 * MIB);
    expect(STAGING_MAX_BYTES).toBe(200 * MIB);
    expect(STAGING_MAX_BYTES).toBeGreaterThan(MAX_SINGLE_ITEM_BYTES);
  });
});
