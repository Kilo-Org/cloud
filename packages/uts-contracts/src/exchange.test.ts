import { UTS_RUNTIME_DELEGATION_ACTOR as STS_RUNTIME_DELEGATION_ACTOR } from '@kilocode/sts-contracts/service-names';
import { describe, expect, it, vi } from 'vitest';
import {
  RuntimeDelegationDeadlineSchema,
  RuntimeDelegationRequestSchema,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_TOKEN_DEFAULT_RETRY_AFTER_SECONDS,
  UTS_TOKEN_EXCHANGE_ERROR_CODES,
  UTS_TOKEN_MAX_RETRY_AFTER_SECONDS,
  UTS_TOKEN_RESPONSE_MAX_BYTES,
  UTS_TOKEN_SLOW_DOWN_MAX_RETRY_AFTER_SECONDS,
  readUtsTokenResponseBody,
  utsTokenExchangeErrorCode,
  utsTokenRetryAfterSeconds,
} from './exchange';

describe('Cloud Agent delegation input', () => {
  it('re-exports the canonical runtime delegation workload identity', () => {
    expect(UTS_RUNTIME_DELEGATION_ACTOR).toBe('cloud-agent-next');
    expect(UTS_RUNTIME_DELEGATION_ACTOR).toBe(STS_RUNTIME_DELEGATION_ACTOR);
  });
  it('reads Unix seconds without accepting milliseconds, fractional seconds or exponents', () => {
    expect(RuntimeDelegationDeadlineSchema.parse('1796230800')).toBe(1796230800);
    for (const value of ['1796230800000', '1796230800.5', '1e9', ' 1796230800']) {
      expect(RuntimeDelegationDeadlineSchema.safeParse(value).success).toBe(false);
    }
  });

  it('does not accept subject or tenant overrides on a renewal request', () => {
    const request = { delegation_id: 'b6806bf2-2f0f-421d-a010-30b3c8873da2' };
    expect(RuntimeDelegationRequestSchema.safeParse(request).success).toBe(true);
    for (const field of ['sub', 'org', 'scope']) {
      const parsed = RuntimeDelegationRequestSchema.safeParse({ ...request, [field]: 'override' });
      expect(parsed.success).toBe(false);
    }
  });
});

describe('token exchange response contract', () => {
  it('keeps the canonical response bounds', () => {
    expect(UTS_TOKEN_RESPONSE_MAX_BYTES).toBe(16_384);
    expect(UTS_TOKEN_DEFAULT_RETRY_AFTER_SECONDS).toBe(5);
    expect(UTS_TOKEN_MAX_RETRY_AFTER_SECONDS).toBe(3_600);
    expect(UTS_TOKEN_SLOW_DOWN_MAX_RETRY_AFTER_SECONDS).toBe(60);
    expect(UTS_TOKEN_EXCHANGE_ERROR_CODES).toContain('slow_down');
  });

  it('parses Retry-After with a default and a bounded clamp', () => {
    for (const header of [null, '', 'soon', '-1', '1.5', '1234567890']) {
      expect(utsTokenRetryAfterSeconds(header)).toBe(5);
    }
    expect(utsTokenRetryAfterSeconds('0')).toBe(1);
    expect(utsTokenRetryAfterSeconds('7')).toBe(7);
    expect(utsTokenRetryAfterSeconds('999999999')).toBe(3_600);
    expect(utsTokenRetryAfterSeconds('999999999', 60)).toBe(60);
    expect(utsTokenRetryAfterSeconds('7', 60)).toBe(7);
  });

  it('recognizes only the canonical token-exchange error codes', () => {
    expect(utsTokenExchangeErrorCode({ error: 'invalid_grant' })).toBe('invalid_grant');
    expect(utsTokenExchangeErrorCode({ error: 'slow_down' })).toBe('slow_down');
    expect(utsTokenExchangeErrorCode({ error: 'other_error' })).toBe('other');
    expect(utsTokenExchangeErrorCode(null)).toBe('other');
    expect(utsTokenExchangeErrorCode('invalid_grant')).toBe('other');
  });

  it('rejects a declared oversized body without reading it', async () => {
    const cancel = vi.fn(async () => {});
    let pulls = 0;
    const pull = () => {
      pulls += 1;
    };
    const response = new Response(
      new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 }),
      {
        headers: { 'content-length': String(UTS_TOKEN_RESPONSE_MAX_BYTES + 1) },
      }
    );
    await expect(readUtsTokenResponseBody(response)).resolves.toEqual({
      ok: false,
      reason: 'too_large',
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(pulls).toBe(0);
  });

  it('classifies streamed oversized and non-byte bodies separately', async () => {
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(UTS_TOKEN_RESPONSE_MAX_BYTES));
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });
    await expect(readUtsTokenResponseBody(new Response(oversized))).resolves.toEqual({
      ok: false,
      reason: 'too_large',
    });

    const nonByte = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue('not-bytes' as unknown as Uint8Array);
        controller.close();
      },
    });
    const response = new Response(nonByte);
    await expect(readUtsTokenResponseBody(response)).resolves.toEqual({
      ok: false,
      reason: 'invalid_chunk',
    });
    expect(response.body?.locked).toBe(false);
  });

  it('reports a broken stream as a read error without throwing', async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('stream interrupted'));
      },
    });
    await expect(readUtsTokenResponseBody(new Response(broken))).resolves.toEqual({
      ok: false,
      reason: 'read_error',
    });
  });

  it('parses JSON and turns empty or malformed bodies into null', async () => {
    await expect(
      readUtsTokenResponseBody(new Response(JSON.stringify({ error: 'invalid_grant' })))
    ).resolves.toEqual({ ok: true, body: { error: 'invalid_grant' } });
    await expect(readUtsTokenResponseBody(new Response(''))).resolves.toEqual({
      ok: true,
      body: null,
    });
    await expect(readUtsTokenResponseBody(new Response('{broken'))).resolves.toEqual({
      ok: true,
      body: null,
    });
  });
});
