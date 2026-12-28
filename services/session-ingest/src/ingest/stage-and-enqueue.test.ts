import { describe, expect, it, vi } from 'vitest';

vi.mock('../dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(),
}));

import { getSessionIngestDO } from '../dos/SessionIngestDO';
import type { Env } from '../env';
import { INGEST_CHUNK_MAX_BYTES } from '../util/ingest-limits';
import { stageAndEnqueue, toRpcBody } from './stage-and-enqueue';
import { decodeIngestQueueMessage, encodeIngestQueueMessage } from './queue-message';
import { parseQueueTraceContext } from '../trace';

const encoder = new TextEncoder();

function makeEnv() {
  return {
    INGEST_QUEUE: { send: vi.fn(async () => undefined) },
    SESSION_INGEST_R2: { delete: vi.fn(async () => undefined) },
  } as unknown as Env;
}

const params = {
  r2Key: 'ingest/usr_1/ses_1/req_1',
  kiloUserId: 'usr_1',
  sessionId: 'ses_1',
  ingestVersion: 2,
};

describe('toRpcBody', () => {
  it('reads a measured small stream into bytes so it can cross the local DO RPC', async () => {
    const body = new Blob([encoder.encode('{"data":[]}')]).stream();
    expect(await toRpcBody(body, 11)).toBeInstanceOf(Uint8Array);
  });

  it('keeps a body larger than the direct-ingest budget as a stream', async () => {
    const body = new Blob(['x']).stream();
    expect(await toRpcBody(body, INGEST_CHUNK_MAX_BYTES + 1)).toBe(body);
  });

  it('keeps an unmeasured body as a stream', async () => {
    const body = new Blob(['x']).stream();
    expect(await toRpcBody(body, undefined)).toBe(body);
  });

  it('passes small bytes through unchanged', () => {
    const bytes = encoder.encode('{"data":[1]}');
    return expect(toRpcBody(bytes, bytes.byteLength)).resolves.toBe(bytes);
  });

  it('streams bytes larger than the budget to respect the RPC payload limit', async () => {
    const bytes = new Uint8Array(INGEST_CHUNK_MAX_BYTES + 1);
    expect(await toRpcBody(bytes, bytes.byteLength)).toBeInstanceOf(ReadableStream);
  });

  it('keeps bytes exactly at the budget by value', async () => {
    const bytes = new Uint8Array(INGEST_CHUNK_MAX_BYTES);
    expect(await toRpcBody(bytes, bytes.byteLength)).toBe(bytes);
  });

  it('rejects a body larger than the staging byte budget', async () => {
    const body = new Blob([new Uint8Array(INGEST_CHUNK_MAX_BYTES + 1)]).stream();
    await expect(toRpcBody(body, 1)).rejects.toThrow('Ingest body exceeds the staging byte budget');
  });
});

describe('stageAndEnqueue', () => {
  it('transfers a measured streamed body to the DO by value and enqueues the key', async () => {
    const stageR2Object = vi.fn(async (_params: { key: string }, _body: Uint8Array) => true);
    vi.mocked(getSessionIngestDO).mockReturnValue({ stageR2Object } as never);

    const accepted = await stageAndEnqueue(
      makeEnv(),
      params,
      new Blob([encoder.encode('{"data":[]}')]).stream(),
      11
    );

    expect(accepted).toBe(true);
    expect(stageR2Object).toHaveBeenCalledTimes(1);
    const body = stageR2Object.mock.calls[0]?.[1] as Uint8Array;
    expect(body).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(body)).toBe('{"data":[]}');
  });
});

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACESTATE = 'rojo=00f067aa0ba902b7';

describe('trace context queue carrier', () => {
  it.each([false, true])(
    'preserves trace_context through enqueue and decode (scoped: %s)',
    async scoped => {
      const env = makeEnv();
      vi.mocked(getSessionIngestDO).mockReturnValue({
        stageR2Object: vi.fn(async () => true),
      } as never);

      await expect(
        stageAndEnqueue(
          env,
          {
            ...params,
            ...(scoped && { expectedOrganizationId: null }),
            trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
          },
          new Uint8Array([1]),
          1
        )
      ).resolves.toBe(true);

      const sent = vi.mocked(env.INGEST_QUEUE.send).mock.calls[0]?.[0];
      expect(sent).toMatchObject({
        ...(scoped ? { scopedUploadV1: expect.anything() } : {}),
      });
      const decoded = decodeIngestQueueMessage(sent);
      expect(decoded).not.toBeNull();
      expect(decoded?.trace_context).toEqual({
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
      });
      expect(parseQueueTraceContext(decoded?.trace_context)).toEqual({
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
        traceId: TRACE_ID,
      });
    }
  );

  function rawMessage(scoped: boolean, extra: Record<string, unknown>) {
    const message = {
      r2Key: params.r2Key,
      kiloUserId: params.kiloUserId,
      sessionId: params.sessionId,
      ingestVersion: params.ingestVersion,
      ingestedAt: 1,
      ...(scoped && { expectedOrganizationId: null }),
      ...extra,
    };
    return scoped ? { scopedUploadV1: message } : message;
  }

  it.each([false, true])(
    'drops a malformed traceparent from a raw wire body without dropping the message (scoped: %s)',
    scoped => {
      const invalidTraceparents: unknown[] = [
        'not-a-traceparent',
        '',
        123,
        null,
        { traceparent: TRACEPARENT },
      ];
      for (const traceparent of invalidTraceparents) {
        const decoded = decodeIngestQueueMessage(
          rawMessage(scoped, {
            trace_context: { traceparent, tracestate: TRACESTATE },
          })
        );
        expect(decoded).not.toBeNull();
        expect(decoded).toMatchObject({
          r2Key: params.r2Key,
          kiloUserId: params.kiloUserId,
          sessionId: params.sessionId,
          ingestVersion: params.ingestVersion,
        });
        expect(decoded).not.toHaveProperty('trace_context');
      }
    }
  );

  it.each([false, true])(
    'sanitizes an extra key inside trace_context instead of dropping the message (scoped: %s)',
    scoped => {
      const decoded = decodeIngestQueueMessage(
        rawMessage(scoped, {
          trace_context: { traceparent: TRACEPARENT, unexpected: true },
        })
      );
      expect(decoded).not.toBeNull();
      expect(decoded?.trace_context).toEqual({ traceparent: TRACEPARENT });
      expect(decoded?.trace_context).not.toHaveProperty('unexpected');
    }
  );

  it.each([
    ['control character', 'rojo=\u0001'],
    ['oversized value', 'rojo='.concat('x'.repeat(512))],
  ])(
    'drops a malformed raw tracestate (%s) but keeps a valid traceparent (legacy and scoped)',
    (_label, tracestate) => {
      for (const scoped of [false, true]) {
        const decoded = decodeIngestQueueMessage(
          rawMessage(scoped, {
            trace_context: { traceparent: TRACEPARENT, tracestate },
          })
        );
        expect(decoded).not.toBeNull();
        expect(decoded?.trace_context).toEqual({ traceparent: TRACEPARENT });
      }
    }
  );

  it('omits trace_context completely for untraced messages', () => {
    const message = {
      r2Key: params.r2Key,
      kiloUserId: params.kiloUserId,
      sessionId: params.sessionId,
      ingestVersion: params.ingestVersion,
      ingestedAt: 1,
    };
    const encoded = encodeIngestQueueMessage(message);
    expect(encoded).not.toHaveProperty('trace_context');
    expect(decodeIngestQueueMessage(encoded)).toEqual(message);
  });

  it('still rejects unknown keys while tolerating a malformed trace_context', () => {
    const base = {
      r2Key: params.r2Key,
      kiloUserId: params.kiloUserId,
      sessionId: params.sessionId,
      ingestVersion: params.ingestVersion,
      ingestedAt: 1,
    };
    expect(decodeIngestQueueMessage({ ...base, unexpected: true })).toBeNull();
    expect(
      decodeIngestQueueMessage({
        ...base,
        expectedOrganizationId: null,
        unexpected: true,
      })
    ).toBeNull();
    expect(
      decodeIngestQueueMessage({
        scopedUploadV1: { ...base, expectedOrganizationId: null, unexpected: true },
      })
    ).toBeNull();
    const decoded = decodeIngestQueueMessage({
      ...base,
      trace_context: { traceparent: 'not-a-traceparent' },
    });
    expect(decoded).toEqual(base);
  });
});

describe('bounded stageAndEnqueue', () => {
  it('sends a bounded stream to the storage method without buffering it', async () => {
    const stageBoundedR2Object = vi.fn(async () => true);
    vi.mocked(getSessionIngestDO).mockReturnValue({ stageBoundedR2Object } as never);
    const body = new Blob([encoder.encode('streamed')]).stream();

    await expect(stageAndEnqueue(makeEnv(), params, body, undefined, 1024)).resolves.toBe(true);

    expect(stageBoundedR2Object).toHaveBeenCalledWith(
      { kiloUserId: params.kiloUserId, sessionId: params.sessionId, key: params.r2Key },
      body,
      1024
    );
  });

  it('converts the storage byte-limit result into a staging overflow', async () => {
    const stageBoundedR2Object = vi.fn(async () => 'too_large' as const);
    const send = vi.fn(async () => undefined);
    const env = { ...makeEnv(), INGEST_QUEUE: { send } } as unknown as Env;
    vi.mocked(getSessionIngestDO).mockReturnValue({ stageBoundedR2Object } as never);
    const body = new Blob([encoder.encode('streamed')]).stream();

    await expect(stageAndEnqueue(env, params, body, undefined, 4)).rejects.toThrow(
      'Ingest body exceeds the staging byte budget'
    );
    expect(send).not.toHaveBeenCalled();
  });
});
