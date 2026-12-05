import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_PAT_LOOKUP_PATH,
  type UtsPatLookupResult,
} from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WaitUntil } from '../../src/db/client';
import {
  PAT_TOUCH_INTERVAL_MS,
  PAT_TOUCH_MEMORY,
  patLastUsedTouch,
  patTouchScheduler,
  patTouches,
} from '../../src/pat/last-used';
import { handlePatLookup } from '../../src/pat/http';

const HASH = 'ab'.repeat(32);

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

function found(patId: string): UtsPatLookupResult {
  return {
    status: 'found',
    record: {
      patId,
      subject: 'oauth/test-subject',
      audience: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      org: null,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    },
  };
}

function lookupRequest(): Request {
  return new Request(`https://uts.example.test${UTS_PAT_LOOKUP_PATH}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash: HASH }),
  });
}

async function answerWith(result: UtsPatLookupResult, touch: (patId: string) => void) {
  const response = await handlePatLookup(lookupRequest(), {
    environment: 'production',
    callers: async () => ({ status: 'verified', workload: 'ai-gateway' }),
    lookup: async () => result,
    touch,
  });
  return { status: response.status, body: await response.text() };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the PAT last-used touch', () => {
  it('touches only a live, found PAT', async () => {
    const touch = vi.fn();
    const patId = crypto.randomUUID();
    const active = await answerWith(found(patId), touch);
    expect(active.body).toContain('"status":"found"');
    expect(touch).toHaveBeenCalledExactlyOnceWith(patId);

    touch.mockClear();
    expect(await answerWith({ status: 'not_found' }, touch)).toEqual({
      status: 200,
      body: '{"status":"not_found"}',
    });
    expect(await answerWith({ status: 'rate_limited', retryAfterSeconds: 1 }, touch)).toEqual({
      status: 429,
      body: '{"status":"rate_limited","retryAfterSeconds":1}',
    });
    expect(await answerWith({ status: 'unavailable', retryAfterSeconds: 2 }, touch)).toEqual({
      status: 503,
      body: '{"status":"unavailable","retryAfterSeconds":2}',
    });
    expect(touch).not.toHaveBeenCalled();
  });

  it('does not touch a PAT that expired between the query and the answer', async () => {
    const touch = vi.fn<(patId: string) => void>();
    const record = found(crypto.randomUUID());
    if (record.status !== 'found') throw new Error('expected found');
    expect(
      await answerWith({ status: 'found', record: { ...record.record, expiresAt: 1 } }, touch)
    ).toEqual({
      status: 200,
      body: '{"status":"not_found"}',
    });
    expect(touch).not.toHaveBeenCalled();
  });

  it('answers the lookup when the scheduler throws', async () => {
    const logs = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(
      await answerWith(found(crypto.randomUUID()), () => {
        throw new Error('scheduler failed');
      })
    ).toEqual({ status: 200, body: expect.stringContaining('"status":"found"') });
    expect(JSON.stringify(logs.mock.calls)).toContain('uts.pat_lookup.touch_failed');
  });

  it('touches a PAT at most once an hour and again after the hour', () => {
    const { context, promises } = waitUntilCollector();
    const touches = patTouches();
    const touch = vi.fn<(patId: string) => Promise<void>>(async () => undefined);
    let now = 1_800_000_000_000;
    const schedule = patTouchScheduler(context, touch, touches, () => now);

    schedule('pat-a');
    now += PAT_TOUCH_INTERVAL_MS - 1;
    schedule('pat-a');
    expect(touch).toHaveBeenCalledExactlyOnceWith('pat-a');
    expect(promises).toHaveLength(1);

    now += 1;
    schedule('pat-a');
    expect(touch).toHaveBeenCalledTimes(2);
    expect(promises).toHaveLength(2);
  });

  it('keeps one entry per PAT up to a bounded memory and evicts the oldest id', () => {
    const { context } = waitUntilCollector();
    const touches = patTouches();
    const now = 1_800_000_000_000;
    const schedule = patTouchScheduler(
      context,
      async () => undefined,
      touches,
      () => now
    );

    for (let index = 0; index <= PAT_TOUCH_MEMORY; index++) schedule(`pat-${index}`);

    expect(touches.lastTouched.size).toBe(PAT_TOUCH_MEMORY);
    expect(touches.lastTouched.has('pat-0')).toBe(false);
    expect(touches.lastTouched.has(`pat-${PAT_TOUCH_MEMORY}`)).toBe(true);
  });

  it('swallows a failed background touch instead of rejecting waitUntil', async () => {
    const logs = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { context, promises } = waitUntilCollector();
    const schedule = patTouchScheduler(
      context,
      async () => {
        throw new Error('database down');
      },
      patTouches(),
      () => 0
    );

    expect(() => schedule('pat-a')).not.toThrow();
    await expect(Promise.all(promises)).resolves.toEqual([undefined]);
    expect(JSON.stringify(logs.mock.calls)).toContain('uts.pat_lookup.touch_failed');
  });

  it('is a no-op without an identity-store binding', () => {
    const { context, promises } = waitUntilCollector();
    const schedule = patLastUsedTouch({}, context);
    expect(() => schedule('pat-a')).not.toThrow();
    expect(promises).toHaveLength(0);
  });
});
