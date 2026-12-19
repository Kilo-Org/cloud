import { describe, it, expect, vi } from 'vitest';
import {
  classifyInitiateResponse,
  INITIATE_SUCCESS_BODY_READ_FAILED,
  InitiateSuccessBodyReadError,
} from './initiate-response';

function makeResponse(status: number, body = '', headers?: HeadersInit): Response {
  return new Response(body, { status, headers });
}

describe('classifyInitiateResponse', () => {
  it('returns ack for 200 OK after consuming the success body', async () => {
    const response = makeResponse(200, '{"result":{"data":{"status":"running"}}}');
    const result = await classifyInitiateResponse(response);
    expect(result).toEqual({ action: 'ack' });
    expect(response.bodyUsed).toBe(true);
  });

  it('throws a coded error when the success body cannot be read', async () => {
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('stream reset'));
        },
      }),
      { status: 200 }
    );

    const classification = classifyInitiateResponse(response);
    await expect(classification).rejects.toBeInstanceOf(InitiateSuccessBodyReadError);
    await expect(classification).rejects.toMatchObject({
      code: INITIATE_SUCCESS_BODY_READ_FAILED,
    });
  });

  it('returns ack for 409 (execution already in progress)', async () => {
    const result = await classifyInitiateResponse(
      makeResponse(409, 'Execution already in progress')
    );
    expect(result).toEqual({ action: 'ack' });
  });

  it('returns fail for 409 with empty body', async () => {
    const result = await classifyInitiateResponse(makeResponse(409));
    expect(result).toEqual({ action: 'fail', errorMessage: '' });
  });

  it('returns ack for 409 "Session has already been initiated"', async () => {
    const result = await classifyInitiateResponse(
      makeResponse(409, 'Session has already been initiated')
    );
    expect(result).toEqual({ action: 'ack' });
  });

  it('returns retry for 409 with retryable error data', async () => {
    const body = JSON.stringify({
      error: {
        message: 'Compute is stopping',
        data: { code: 'COMPUTE_STOPPING', retryable: true },
      },
    });
    const result = await classifyInitiateResponse(makeResponse(409, body));
    expect(result).toEqual({
      action: 'retry',
      errorMessage: `initiateFromKilocodeSessionV2 returned retryable 409: ${body}`,
    });
  });

  it('returns retry for 409 with retryable client error data', async () => {
    const body = JSON.stringify({
      error: { message: 'Compute is stopping', data: { clientError: { retryable: true } } },
    });
    const result = await classifyInitiateResponse(makeResponse(409, body));
    expect(result.action).toBe('retry');
  });

  it('returns retry for 409 with a valid Retry-After header', async () => {
    const result = await classifyInitiateResponse(
      makeResponse(409, 'conflict', { 'retry-after': '45' })
    );
    expect(result).toMatchObject({ action: 'retry', retryAfterSeconds: 45 });
  });

  it('returns fail for 409 with retryable false despite Retry-After', async () => {
    const body = JSON.stringify({ error: { data: { retryable: false } } });
    const response = makeResponse(409, body, { 'retry-after': '45' });
    const result = await classifyInitiateResponse(response);
    expect(result).toEqual({ action: 'fail', errorMessage: body });
  });

  it('returns fail for non-retryable 409 conflict', async () => {
    const body = JSON.stringify({ error: { message: 'Conflict' } });
    const result = await classifyInitiateResponse(makeResponse(409, body));
    expect(result).toEqual({ action: 'fail', errorMessage: body });
  });

  it('returns retry for 429 Too Many Requests', async () => {
    const body = JSON.stringify({ error: { data: { code: 'PENDING_QUEUE_FULL' } } });
    const result = await classifyInitiateResponse(makeResponse(429, body));
    expect(result).toEqual({
      action: 'retry',
      errorMessage: `initiateFromKilocodeSessionV2 returned retryable 429: ${body}`,
    });
  });

  it('parses and clamps Retry-After delta-seconds on 429', async () => {
    const cases = [
      ['0', 1],
      ['120', 120],
      ['900', 300],
      ['soon', undefined],
    ] as const;
    for (const [value, retryAfterSeconds] of cases) {
      const result = await classifyInitiateResponse(
        makeResponse(429, 'busy', { 'retry-after': value })
      );
      expect(result.action).toBe('retry');
      if (retryAfterSeconds === undefined) expect(result).not.toHaveProperty('retryAfterSeconds');
      else expect(result).toMatchObject({ retryAfterSeconds });
    }
  });

  it('parses Retry-After HTTP-date on 429', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
      const result = await classifyInitiateResponse(
        makeResponse(429, 'busy', { 'retry-after': 'Sat, 19 Dec 2026 00:01:00 GMT' })
      );
      expect(result).toMatchObject({ action: 'retry', retryAfterSeconds: 60 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards Retry-After on 503', async () => {
    const result = await classifyInitiateResponse(
      makeResponse(503, 'unavailable', { 'retry-after': '30' })
    );
    expect(result).toEqual({
      action: 'retry',
      errorMessage: 'initiateFromKilocodeSessionV2 returned retryable 503: unavailable',
      retryAfterSeconds: 30,
    });
  });

  it('returns ack for 400 "Session has already been initiated"', async () => {
    const result = await classifyInitiateResponse(
      makeResponse(400, 'Session has already been initiated')
    );
    expect(result).toEqual({ action: 'ack' });
  });

  it('returns retry for 503 (retryable sandbox failure)', async () => {
    const result = await classifyInitiateResponse(makeResponse(503, 'sandbox startup failed'));
    expect(result).toEqual({
      action: 'retry',
      errorMessage: 'initiateFromKilocodeSessionV2 returned retryable 503: sandbox startup failed',
    });
  });

  it('returns retry for 503 with empty body', async () => {
    const result = await classifyInitiateResponse(makeResponse(503));
    expect(result).toEqual({
      action: 'retry',
      errorMessage: 'initiateFromKilocodeSessionV2 returned retryable 503: ',
    });
  });

  it('returns throw for generic 500', async () => {
    const result = await classifyInitiateResponse(makeResponse(500, 'Internal server error'));
    expect(result).toEqual({
      action: 'throw',
      errorMessage: 'initiateFromKilocodeSessionV2 failed: 500 - Internal server error',
    });
  });

  it('returns throw for 502', async () => {
    const result = await classifyInitiateResponse(makeResponse(502, 'Bad gateway'));
    expect(result).toEqual({
      action: 'throw',
      errorMessage: 'initiateFromKilocodeSessionV2 failed: 502 - Bad gateway',
    });
  });

  it('returns fail for 402 (insufficient balance)', async () => {
    const result = await classifyInitiateResponse(makeResponse(402, 'Insufficient credits'));
    expect(result).toEqual({
      action: 'fail',
      errorMessage: 'Insufficient credits',
    });
  });

  it('returns fail for 402 with empty body, using default message', async () => {
    const result = await classifyInitiateResponse(makeResponse(402));
    expect(result).toEqual({
      action: 'fail',
      errorMessage: 'Insufficient balance',
    });
  });

  it('returns fail for other 4xx errors', async () => {
    const result = await classifyInitiateResponse(makeResponse(422, 'Validation failed'));
    expect(result).toEqual({
      action: 'fail',
      errorMessage: 'Validation failed',
    });
  });

  it('returns fail for 400 without "Session has already been initiated"', async () => {
    const result = await classifyInitiateResponse(makeResponse(400, 'Bad request'));
    expect(result).toEqual({
      action: 'fail',
      errorMessage: 'Bad request',
    });
  });

  // 503 is classified distinctly from other 5xx — verify ordering
  it('classifies 503 as retry, not generic throw', async () => {
    const result = await classifyInitiateResponse(makeResponse(503, 'workspace error'));
    expect(result.action).toBe('retry');
  });

  it('classifies 500 as throw, not retry', async () => {
    const result = await classifyInitiateResponse(makeResponse(500, 'crash'));
    expect(result.action).toBe('throw');
  });
});
