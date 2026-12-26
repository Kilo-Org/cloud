import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { RetryAfterError } from '@kilocode/web-shared/lib/trpc/transport';
import {
  SESSION_SYNC_LIMITS,
  getSessionState,
  parseBatchRequestBody,
} from '@/lib/session-sync/client';

const mockSessionSyncWorkerUrl = { value: 'https://session-sync.example.test' };
jest.mock('@/lib/web-config.server', () => ({
  get SESSION_SYNC_WORKER_URL() {
    return mockSessionSyncWorkerUrl.value;
  },
}));

const SESSION_ID = 'ses_test_1';
const AUTHORIZATION = ['Bearer', 'grant-token'].join(' ');
const BATCH_ID = '00000000-0000-4000-8000-000000000505';
const SOURCE_ID = '00000000-0000-4000-8000-000000000404';

function liveState() {
  return {
    version: 1,
    sessionID: SESSION_ID,
    tenant: { type: 'user', id: '00000000-0000-4000-8000-000000000101' },
    deleted: false,
    creatorID: '00000000-0000-4000-8000-000000000101',
    sourceID: null,
    position: 0,
    revision: 0,
    batches: 0,
    lastReceipt: null,
    usage: { entities: 0, inlineBytes: 0, blobBytes: 0 },
    createdAt: 1,
    updatedAt: 1,
  };
}

function batchBodyWithValue(value: unknown): string {
  return JSON.stringify({
    version: 1,
    sourceID: SOURCE_ID,
    batchID: BATCH_ID,
    after: 0,
    through: 1,
    changes: [{ op: 'put', kind: 'message', id: 'message-1', value }],
  });
}

describe('session-sync client', () => {
  let fetchSpy: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('preserves Retry-After and retryAt on a 503 service_overloaded response', async () => {
    const retryAt = Date.UTC(2026, 0, 1, 0, 0, 5);
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: 'service_overloaded', message: 'busy', retryAt } }),
        { status: 503, headers: { 'retry-after': '3' } }
      )
    );

    const error = await getSessionState(SESSION_ID, { authorization: AUTHORIZATION }).then(
      () => null,
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: 'busy' });
    expect((error as TRPCError).cause).toBeInstanceOf(RetryAfterError);
    expect((error as TRPCError).cause).toMatchObject({
      retryAfterSeconds: 3,
      retryAt: new Date(retryAt).toISOString(),
    });
  });

  it('forwards retryAt from a 429 body even without a Retry-After header', async () => {
    const retryAt = Date.now() + 60_000;
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: 'rate_limited', message: 'slow down', retryAt } }),
        { status: 429 }
      )
    );

    const error = await getSessionState(SESSION_ID, { authorization: AUTHORIZATION }).then(
      () => null,
      (caught: unknown) => caught
    );

    expect(error).toMatchObject({ code: 'TOO_MANY_REQUESTS', message: 'slow down' });
    expect((error as TRPCError).cause).toBeInstanceOf(RetryAfterError);
    expect((error as TRPCError).cause).toMatchObject({
      retryAt: new Date(retryAt).toISOString(),
    });
    expect(((error as TRPCError).cause as RetryAfterError).retryAfterSeconds).toBeUndefined();
  });

  it('rejects an unpaired surrogate session ID as BAD_REQUEST without fetching', async () => {
    await expect(
      getSessionState('ses\uD800', { authorization: AUTHORIZATION })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Invalid session ID' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('ignores inherited prototype keys in upstream error codes', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'constructor', message: 'bad upstream' } }), {
        status: 400,
      })
    );

    await expect(
      getSessionState(SESSION_ID, { authorization: AUTHORIZATION })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'bad upstream' });
  });

  it('caps a forwarded upstream error message', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: 'invalid_request', message: 'x'.repeat(10_000) } }),
        { status: 400 }
      )
    );

    const error = await getSessionState(SESSION_ID, { authorization: AUTHORIZATION }).then(
      () => null,
      (caught: unknown) => caught
    );

    expect(error).toMatchObject({ code: 'BAD_REQUEST' });
    expect((error as TRPCError).message).toHaveLength(2000);
  });

  it('bounds an oversized success response by streaming cap and cancels it', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(512 * 1024));
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
    });
    fetchSpy.mockResolvedValue(new Response(stream, { status: 200 }));

    await expect(
      getSessionState(SESSION_ID, { authorization: AUTHORIZATION })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(pulls).toBeLessThan(12);
  });

  it('falls back to status mapping when an error body exceeds its byte cap', async () => {
    fetchSpy.mockResolvedValue(
      new Response('x'.repeat(64 * 1024 + 1), {
        status: 503,
        headers: { 'retry-after': '3' },
      })
    );

    const error = await getSessionState(SESSION_ID, { authorization: AUTHORIZATION }).then(
      () => null,
      (caught: unknown) => caught
    );
    expect(error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session sync request failed (503)',
    });
    expect((error as TRPCError).cause).toMatchObject({ retryAfterSeconds: 3 });
  });

  it('rejects an oversized batch body with PAYLOAD_TOO_LARGE', () => {
    expect(() => parseBatchRequestBody('x'.repeat(SESSION_SYNC_LIMITS.batchBytes + 1))).toThrow(
      expect.objectContaining({ code: 'PAYLOAD_TOO_LARGE' })
    );
  });

  it('rejects a single inline value over the per-value node budget as PAYLOAD_TOO_LARGE', () => {
    const value = Array.from({ length: SESSION_SYNC_LIMITS.jsonValueNodes }, () => 1);
    expect(() => parseBatchRequestBody(batchBodyWithValue(value))).toThrow(
      expect.objectContaining({ code: 'PAYLOAD_TOO_LARGE' })
    );
  });

  it('still accepts a valid batch body', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify(liveState()), { status: 200 }));
    const parsed = batchBodyWithValue({ text: 'hi' });
    expect(() => parseBatchRequestBody(parsed)).not.toThrow();
    await expect(getSessionState(SESSION_ID, { authorization: AUTHORIZATION })).resolves.toEqual(
      liveState()
    );
  });
});
