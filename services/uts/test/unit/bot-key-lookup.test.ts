import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_BOT_KEY_LOOKUP_PATH,
  UTS_PAT_LOOKUP_PATH,
  type UtsBotKeyLookupResult,
} from '@kilocode/uts-contracts';
import { PAT_LOOKUP_TIMEOUT_MS } from '@kilocode/verify';
import type * as VerifyModule from '@kilocode/verify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import type { PatLookupTarget } from '../../src/db/lookups';
import { handleBotKeyLookup, handlePatLookup } from '../../src/pat/http';

const HASH = 'cd'.repeat(32);
const DEADLINE_MS = PAT_LOOKUP_TIMEOUT_MS - 500;

function found(botKeyId: string, validUntilSeconds: number): UtsBotKeyLookupResult {
  return {
    status: 'found',
    record: {
      botKeyId,
      org: crypto.randomUUID(),
      audience: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      validUntil: validUntilSeconds,
    },
  };
}

function lookupRequest(path: string = UTS_BOT_KEY_LOOKUP_PATH): Request {
  return new Request(`https://uts.example.test${path}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash: HASH }),
  });
}

async function settleMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index++) await Promise.resolve();
}

async function expectDeadlineTimeout(start: () => Promise<Response>, event: string): Promise<void> {
  vi.useFakeTimers();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const responsePromise = start();
  await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
  expect(error).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const response = await responsePromise;
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('2');
  expect(await response.text()).toBe(
    JSON.stringify({ status: 'unavailable', retryAfterSeconds: 2 })
  );
  expect(error).toHaveBeenCalledTimes(1);
  expect(JSON.parse(error.mock.calls[0]![0] as string)).toEqual({
    event,
    stage: 'http_deadline',
    deadlineMs: DEADLINE_MS,
  });
}

async function startTimedOutLookup() {
  vi.useFakeTimers();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const lookupStarted = Promise.withResolvers<void>();
  const lookupOutcome = Promise.withResolvers<never>();
  const responsePromise = handleBotKeyLookup(lookupRequest(), {
    environment: 'production',
    callers: async () => ({ status: 'verified', workload: 'ai-gateway' }),
    lookup: () => {
      lookupStarted.resolve();
      return lookupOutcome.promise;
    },
  });
  await lookupStarted.promise;
  await vi.advanceTimersByTimeAsync(DEADLINE_MS);
  const response = await responsePromise;
  expect(response.status).toBe(503);
  expect(error).toHaveBeenCalledTimes(1);
  return { error, lookupOutcome };
}

async function answerWith(
  result: UtsBotKeyLookupResult,
  touch: (botKeyId: string) => void,
  targets: PatLookupTarget[] = []
) {
  const response = await handleBotKeyLookup(lookupRequest(), {
    environment: 'production',
    callers: async () => ({ status: 'verified', workload: 'ai-gateway' }),
    lookup: async (_hash, target) => {
      targets.push(target);
      return result;
    },
    touch,
  });
  return { status: response.status, body: await response.text(), targets };
}

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock('@kilocode/verify');
  vi.resetModules();
  vi.restoreAllMocks();
});

describe('the org bot key HTTPS lookup', () => {
  it('enforces the one inference target inside the lookup', async () => {
    const { targets } = await answerWith(
      found(crypto.randomUUID(), Math.floor(Date.now() / 1000) + 60),
      vi.fn()
    );
    expect(targets).toEqual([
      { audience: KILO_GATEWAY_AUDIENCE, scope: KILO_GATEWAY_INFERENCE_SCOPE },
    ]);
  });

  it('touches only a live, found key', async () => {
    const touch = vi.fn();
    const botKeyId = crypto.randomUUID();
    const live = await answerWith(found(botKeyId, Math.floor(Date.now() / 1000) + 60), touch);
    expect(live.body).toContain('"status":"found"');
    expect(touch).toHaveBeenCalledExactlyOnceWith(botKeyId);

    touch.mockClear();
    const expired = await answerWith(
      found(crypto.randomUUID(), Math.floor(Date.now() / 1000) - 1),
      touch
    );
    expect(expired.status).toBe(200);
    expect(expired.body).toBe('{"status":"not_found"}');
    expect(touch).not.toHaveBeenCalled();

    expect(await answerWith({ status: 'not_found' }, touch)).toMatchObject({ status: 200 });
    expect(await answerWith({ status: 'rate_limited', retryAfterSeconds: 1 }, touch)).toMatchObject(
      { status: 429 }
    );
    expect(await answerWith({ status: 'unavailable', retryAfterSeconds: 2 }, touch)).toMatchObject({
      status: 503,
    });
    expect(touch).not.toHaveBeenCalled();
  });

  it('logs a bounded timeout event for both lookup routes', async () => {
    await expectDeadlineTimeout(
      () =>
        handleBotKeyLookup(lookupRequest(), {
          environment: 'production',
          callers: async () => ({ status: 'verified', workload: 'ai-gateway' }),
          lookup: () => new Promise<never>(() => {}),
        }),
      'uts.bot_key_lookup.timed_out'
    );
    vi.restoreAllMocks();
    vi.useRealTimers();
    await expectDeadlineTimeout(
      () =>
        handlePatLookup(lookupRequest(UTS_PAT_LOOKUP_PATH), {
          environment: 'production',
          callers: async () => ({ status: 'verified', workload: 'ai-gateway' }),
          lookup: () => new Promise<never>(() => {}),
        }),
      'uts.pat_lookup.timed_out'
    );
  });

  it('logs a bounded late rejection from the identity store after the deadline', async () => {
    const { error, lookupOutcome } = await startTimedOutLookup();
    lookupOutcome.reject(
      new IdentityStoreError('retryable', {
        sqlState: '57P01',
        constraint: 'secret_constraint',
        table: 'secret_table',
        systemCode: 'ECONNRESET',
      })
    );
    await settleMicrotasks();
    expect(error).toHaveBeenCalledTimes(2);
    expect(JSON.parse(error.mock.calls[1]![0] as string)).toEqual({
      event: 'uts.bot_key_lookup.late_rejection',
      failure: 'retryable',
      sqlState: '57P01',
      systemCode: 'ECONNRESET',
    });
  });

  it('logs a bounded late rejection for an unexpected error without its raw message', async () => {
    const { error, lookupOutcome } = await startTimedOutLookup();
    lookupOutcome.reject(new Error(`lookup failed for credential ${HASH}`));
    await settleMicrotasks();
    expect(error).toHaveBeenCalledTimes(2);
    const logged = error.mock.calls[1]![0] as string;
    expect(JSON.parse(logged)).toEqual({
      event: 'uts.bot_key_lookup.late_rejection',
      failure: 'unexpected',
    });
    expect(logged).not.toContain(HASH);
  });

  it('does not log a duplicate late rejection for the deadline abort itself', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const callerCheck = Promise.withResolvers<{ status: 'verified'; workload: string }>();
    const responsePromise = handleBotKeyLookup(lookupRequest(), {
      environment: 'production',
      callers: () => callerCheck.promise,
      lookup: async () => ({ status: 'not_found' }),
    });
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    const response = await responsePromise;
    expect(response.status).toBe(503);
    expect(error).toHaveBeenCalledTimes(1);
    callerCheck.resolve({ status: 'verified', workload: 'ai-gateway' });
    await settleMicrotasks();
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.parse(error.mock.calls[0]![0] as string)).toMatchObject({
      event: 'uts.bot_key_lookup.timed_out',
      stage: 'http_deadline',
    });
  });

  it('propagates a pre-deadline rejection without logging it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new IdentityStoreError('retryable', {
      sqlState: '57P01',
      constraint: undefined,
      table: undefined,
      systemCode: 'ETIMEDOUT',
    });
    const responsePromise = handleBotKeyLookup(lookupRequest(), {
      environment: 'production',
      callers: async () => ({ status: 'verified', workload: 'ai-gateway' }),
      lookup: async () => {
        throw failure;
      },
    });
    await expect(responsePromise).rejects.toBe(failure);
    await settleMicrotasks();
    expect(error).not.toHaveBeenCalled();
  });

  it('emits no error log for a normal pre-deadline response', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { status } = await answerWith({ status: 'not_found' }, vi.fn());
    expect(status).toBe(200);
    expect(error).not.toHaveBeenCalled();
  });

  it('derives the route abort deadline and lookup budget from @kilocode/verify', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const sharedTimeoutMs = 12_345;
    vi.doMock('@kilocode/verify', async importOriginal => ({
      ...(await importOriginal<typeof VerifyModule>()),
      PAT_LOOKUP_TIMEOUT_MS: sharedTimeoutMs,
    }));

    const { handleBotKeyLookup: handle } = await import('../../src/pat/http');
    const { PAT_LOOKUP_DEADLINE_MS, PAT_LOOKUP_LEASE_MS } = await import('../../src/pat/lookup');
    expect(PAT_LOOKUP_DEADLINE_MS).toBe(sharedTimeoutMs);
    expect(PAT_LOOKUP_LEASE_MS).toBe(2 * sharedTimeoutMs);

    let settled = false;
    const responsePromise = handle(lookupRequest(), {
      environment: 'production',
      callers: async () => ({ status: 'verified', workload: 'ai-gateway' }),
      lookup: () => new Promise(() => {}),
      touch: vi.fn(),
    }).then(response => {
      settled = true;
      return response;
    });

    await vi.advanceTimersByTimeAsync(sharedTimeoutMs - 501);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const response = await responsePromise;
    expect(settled).toBe(true);
    expect(response.status).toBe(503);
    expect(await response.text()).toBe(
      JSON.stringify({ status: 'unavailable', retryAfterSeconds: 2 })
    );
  });
});
