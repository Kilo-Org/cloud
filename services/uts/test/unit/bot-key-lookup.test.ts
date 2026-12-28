import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_BOT_KEY_LOOKUP_PATH,
  type UtsBotKeyLookupResult,
} from '@kilocode/uts-contracts';
import type * as VerifyModule from '@kilocode/verify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PatLookupTarget } from '../../src/db/lookups';
import { handleBotKeyLookup } from '../../src/pat/http';

const HASH = 'cd'.repeat(32);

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

function lookupRequest(): Request {
  return new Request(`https://uts.example.test${UTS_BOT_KEY_LOOKUP_PATH}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash: HASH }),
  });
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
