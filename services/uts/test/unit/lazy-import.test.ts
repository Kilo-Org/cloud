import { createExecutionContext } from 'cloudflare:test';
import type { MintResult } from '@kilocode/sts-contracts';
import { UTS_SIGN_IN_RESOLVE_SCOPE } from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/env';
import { signInResolver } from '../../src/signin/lazy-import';
import { config } from '../runtime/test-env';

/**
 * The lazy import's one call to the Web app: each failure logs one line with the step, the status
 * or the error and the elapsed time, and never the token or the sign-in input.
 */

type StsBinding = NonNullable<Env['STS']>;

/** An STS binding that answers `answer` to every mint. */
function sts(answer: MintResult): StsBinding {
  return { mintTokens: async () => answer };
}

/** A token that lives an hour: the client serves it and asks for no renewal. */
const futureSeconds = () => Math.floor(Date.now() / 1000) + 3_600;

const issued = (token: string, expiresAt: number): MintResult => ({
  status: 'ok',
  tokens: [
    {
      status: 'issued',
      audience: 'web',
      scope: UTS_SIGN_IN_RESOLVE_SCOPE,
      token,
      jti: 'jti-lazy-import',
      expiresAt,
    },
  ],
});

const input = { provider: 'google' as const, subject: 'provider-subject-1' };

type Recorded = { url: string; authorization: string | null };

/** Answers `fetch` with `answer` and records the one request. */
function standIn(answer: () => Promise<Response> | Response): Recorded[] {
  const calls: Recorded[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: url instanceof Request ? url.url : String(url),
      authorization: headers.get('authorization'),
    });
    return await answer();
  });
  return calls;
}

function logged(errors: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return errors.mock.calls.map(([line]) => JSON.parse(String(line)));
}

/** `Date.now` answers the start time, then one elapsed time; nothing else reads the clock early. */
function clockAt(elapsedMs: number): void {
  vi.spyOn(Date, 'now').mockReturnValueOnce(1_000_000).mockReturnValue(1_000_000 + elapsedMs);
}

afterEach(() => vi.restoreAllMocks());

describe('lazy import failures', () => {
  it('logs a missing binding without calling Web', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetches = standIn(() => Response.json({ outcome: 'missing' }));
    const resolve = signInResolver(undefined, config, createExecutionContext());
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    expect(fetches).toEqual([]);
    expect(logged(errors)).toEqual([
      expect.objectContaining({
        event: 'uts.signin.lazy_import_failed',
        stage: 'unavailable',
        reason: 'no_binding',
      }),
    ]);
  });

  it('logs an STS token that cannot be minted', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetches = standIn(() => Response.json({ outcome: 'missing' }));
    const resolve = signInResolver(
      sts({ status: 'unavailable', retryAfterSeconds: 30 }),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    expect(fetches).toEqual([]);
    const [line] = logged(errors);
    expect(line).toMatchObject({
      event: 'uts.signin.lazy_import_failed',
      stage: 'token',
      reason: 'token_unavailable',
    });
  });

  it('logs a non-2xx answer with its status and the elapsed time', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetches = standIn(() => Response.json({ error: 'unavailable' }, { status: 502 }));
    clockAt(340);
    const resolve = signInResolver(
      sts(issued('sts-token-value', futureSeconds())),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    expect(fetches).toEqual([
      {
        url: 'http://localhost:3000/api/internal/uts/sign-in/resolve',
        authorization: 'Bearer sts-token-value',
      },
    ]);
    const [line] = logged(errors);
    expect(line).toEqual({
      event: 'uts.signin.lazy_import_failed',
      stage: 'http',
      reason: 'not_ok',
      status: 502,
      elapsedMs: 340,
    });
    expect(JSON.stringify(line)).not.toContain('sts-token-value');
  });

  it('logs a timed-out request with the error name and message', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(() => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      });
    });
    clockAt(8_000);
    const resolve = signInResolver(
      sts(issued('sts-token-value', futureSeconds())),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    const [line] = logged(errors);
    expect(line).toEqual({
      event: 'uts.signin.lazy_import_failed',
      stage: 'request',
      reason: 'failed',
      elapsedMs: 8000,
      error: 'TimeoutError',
      message: 'The operation was aborted due to timeout',
    });
  });

  it('logs a body that is not a resolve answer', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(() => Response.json({ outcome: 'ready' }));
    const resolve = signInResolver(
      sts(issued('sts-token-value', futureSeconds())),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    const [line] = logged(errors);
    expect(line).toMatchObject({ stage: 'response', reason: 'invalid', error: 'ZodError' });
  });

  it('logs a resolve that answered retry, and answers it as it is', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(() => Response.json({ outcome: 'retry' }));
    const resolve = signInResolver(
      sts(issued('sts-token-value', futureSeconds())),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'retry' });
    expect(logged(errors)).toEqual([
      expect.objectContaining({
        event: 'uts.signin.lazy_import_failed',
        stage: 'outcome',
        reason: 'retry',
      }),
    ]);
  });

  it('answers a resolve outcome without a line and never logs an input', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    standIn(() => Response.json({ outcome: 'missing' }));
    const resolve = signInResolver(
      sts(issued('sts-token-value', futureSeconds())),
      config,
      createExecutionContext()
    );
    expect(await resolve(input)).toEqual({ outcome: 'missing' });
    expect(errors.mock.calls).toEqual([]);
  });
});
