import { describe, expect, it, vi } from 'vitest';
import {
  PAT_LOOKUP_DEADLINE_MS,
  type BotKeyRow,
  type PatRow,
  lookupBotKeyHash,
  lookupLimiter,
  lookupPatHash,
} from '../../src/pat/lookup';

const HASH = 'ab'.repeat(32);

function patRow(patId = crypto.randomUUID()): PatRow {
  return {
    patId,
    accountId: 'oauth/pat-lookup',
    audience: 'kilo-gateway',
    scope: 'kilo-gateway:inference',
    orgId: null,
    expiresAt: new Date(Date.now() + 86_400_000),
  };
}

function botKeyRow(botKeyId = crypto.randomUUID()): BotKeyRow {
  return {
    botKeyId,
    orgId: 'org/pat-lookup',
    audience: 'kilo-gateway',
    scope: 'kilo-gateway:inference',
    validUntil: new Date(Date.now() + 86_400_000),
  };
}

describe('the credential hash lookup', () => {
  it('coalesces concurrent positive PAT lookups onto one store call and one lease each', async () => {
    const limiter = lookupLimiter();
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    let calls = 0;
    const store = async (): Promise<PatRow | null> => {
      calls += 1;
      await gate;
      return patRow('pat-1');
    };
    const first = lookupPatHash(HASH, store, 2, limiter);
    const second = lookupPatHash(HASH, store, 2, limiter);
    expect(calls).toBe(1);
    expect(limiter.leases.size).toBe(2);
    expect(await lookupPatHash(HASH, store, 2, limiter)).toEqual({
      status: 'rate_limited',
      retryAfterSeconds: 1,
    });

    resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    if (a.status === 'found' && b.status === 'found') {
      expect(a.record.patId).toBe('pat-1');
      expect(a.record).not.toBe(b.record);
    } else {
      throw new Error('expected both coalesced lookups to find the PAT');
    }
    expect(limiter.leases.size).toBe(0);
    expect(limiter.inflight.size).toBe(0);
  });

  it('coalesces concurrent positive bot-key lookups onto one store call', async () => {
    const limiter = lookupLimiter();
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    let calls = 0;
    const store = async (): Promise<BotKeyRow | null> => {
      calls += 1;
      await gate;
      return botKeyRow('bot-key-1');
    };
    const first = lookupBotKeyHash(HASH, store, 4, limiter, Date.now(), 'inference');
    const second = lookupBotKeyHash(HASH, store, 4, limiter, Date.now(), 'inference');
    expect(calls).toBe(1);
    expect(limiter.leases.size).toBe(2);

    resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);
    if (a.status === 'found' && b.status === 'found') {
      expect(a.record.botKeyId).toBe('bot-key-1');
      expect(a.record).not.toBe(b.record);
    } else {
      throw new Error('expected both coalesced lookups to find the bot key');
    }
    expect(limiter.leases.size).toBe(0);
    expect(limiter.inflight.size).toBe(0);
  });

  it('reads the store fresh after a positive lookup settles, so revocation is visible', async () => {
    const limiter = lookupLimiter();
    let calls = 0;
    const store = async (): Promise<PatRow | null> => {
      calls += 1;
      return calls === 1 ? patRow('pat-1') : null;
    };
    expect((await lookupPatHash(HASH, store, 4, limiter)).status).toBe('found');
    expect(await lookupPatHash(HASH, store, 4, limiter)).toEqual({ status: 'not_found' });
    expect(calls).toBe(2);
    expect(limiter.inflight.size).toBe(0);
  });

  it('does not coalesce a PAT lookup with a bot-key lookup of the same hash and target', async () => {
    const limiter = lookupLimiter();
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    let patCalls = 0;
    let botCalls = 0;
    const pat = lookupPatHash(
      HASH,
      async () => {
        patCalls += 1;
        await gate;
        return patRow();
      },
      4,
      limiter
    );
    const bot = lookupBotKeyHash(
      HASH,
      async () => {
        botCalls += 1;
        await gate;
        return botKeyRow();
      },
      4,
      limiter
    );
    resolve();
    const [patAnswer, botAnswer] = await Promise.all([pat, bot]);
    expect(patCalls).toBe(1);
    expect(botCalls).toBe(1);
    expect(patAnswer.status).toBe('found');
    expect(botAnswer.status).toBe('found');
  });

  it('keeps lookups with distinct target keys and hashes isolated', async () => {
    const limiter = lookupLimiter();
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    let calls = 0;
    const store = async (): Promise<PatRow | null> => {
      calls += 1;
      await gate;
      return patRow();
    };
    const inference = lookupPatHash(HASH, store, 4, limiter, Date.now(), 'inference');
    const sandbox = lookupPatHash(HASH, store, 4, limiter, Date.now(), 'sandbox');
    const otherHash = lookupPatHash('cd'.repeat(32), store, 4, limiter, Date.now(), 'inference');
    expect(calls).toBe(3);

    resolve();
    const answers = await Promise.all([inference, sandbox, otherHash]);
    expect(calls).toBe(3);
    expect(answers.map(answer => answer.status)).toEqual(['found', 'found', 'found']);
    expect(limiter.inflight.size).toBe(0);
    expect(limiter.leases.size).toBe(0);
  });

  it('replaces an abandoned in-flight slot with one replacement store call', async () => {
    const limiter = lookupLimiter();
    const now = 1_800_000_000_000;
    const key = `pat_lookup::${HASH}`;
    limiter.inflight.set(key, {
      startedAt: now - PAT_LOOKUP_DEADLINE_MS,
      done: false,
      outcome: undefined,
    });
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    let calls = 0;
    const store = async (): Promise<PatRow | null> => {
      calls += 1;
      await gate;
      return patRow('pat-replaced');
    };
    const first = lookupPatHash(HASH, store, 4, limiter, now);
    const second = lookupPatHash(HASH, store, 4, limiter, now);
    expect(calls).toBe(1);

    resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);
    if (a.status === 'found' && b.status === 'found') {
      expect(a.record.patId).toBe('pat-replaced');
      expect(a.record).not.toBe(b.record);
    } else {
      throw new Error('expected both coalesced lookups to find the PAT');
    }
    expect(limiter.inflight.size).toBe(0);
    expect(limiter.leases.size).toBe(0);
  });

  it('does not evict a still-live in-flight slot when a waiter hits its caller deadline', async () => {
    vi.useFakeTimers();
    try {
      const limiter = lookupLimiter();
      const now = 1_800_000_000_000;
      const key = `pat_lookup::${HASH}`;
      const liveSlot = { startedAt: now, done: false, outcome: undefined };
      limiter.inflight.set(key, liveSlot);

      const waiter = lookupPatHash(HASH, async () => patRow(), 4, limiter, now - 1000);
      await vi.advanceTimersByTimeAsync(PAT_LOOKUP_DEADLINE_MS);
      expect(await waiter).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
      expect(limiter.inflight.get(key)).toBe(liveSlot);
      expect(liveSlot.done).toBe(false);
      expect(limiter.leases.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
