import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PAT_HASH_PATTERN,
  PatHashSchema,
  type UtsBotKeyLookupResult,
  type UtsPatLookupResult,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import type * as PgModule from 'pg';
import type * as DbClientModule from '../../src/db/client';
import { resetObservePersonalDomainSsoCache } from '../../src/grants/personal-sso';
import type { SsoAuthority } from '../../src/sso-authority/ports';
import {
  MAX_LOOKUP_CHAINS,
  PAT_LOOKUP_DEADLINE_MS,
  type BotKeyRow,
  type LookupInflight,
  type PatRow,
  identityStoreBotKeyLookup,
  identityStorePatLookup,
  lookupBotKeyHash,
  lookupLimiter,
  lookupPatHash,
} from '../../src/pat/lookup';

const HASH = 'ab'.repeat(32);
const HASH_BYTES = new Uint8Array(32).fill(0xab);

type LookupStoreOptions = {
  connectionTimeoutMillis?: number;
  connectDeadlineMillis?: number;
  operationDeadlineMillis?: number;
};

type FakePgClient = {
  readonly config: Record<string, unknown>;
  ended: boolean;
  on(): void;
  connect(): Promise<void>;
  end(): Promise<void>;
  query(input: unknown, values?: unknown): Promise<unknown>;
};

const pgMock = vi.hoisted(() => {
  const clients: FakePgClient[] = [];
  const state = {
    connect: async (_client: FakePgClient): Promise<void> => undefined,
    end: async (_client: FakePgClient): Promise<void> => undefined,
    query: async (_client: FakePgClient, _input: unknown, _values?: unknown): Promise<unknown> => ({
      command: 'SELECT',
      rowCount: 0,
      rows: [],
    }),
  };
  return {
    clients,
    state,
    reset() {
      clients.length = 0;
      state.connect = async () => undefined;
      state.end = async () => undefined;
      state.query = async () => ({ command: 'SELECT', rowCount: 0, rows: [] });
    },
  };
});

const identityStoreMock = vi.hoisted(() => ({
  calls: [] as Array<LookupStoreOptions | undefined>,
}));

vi.mock('pg', async importOriginal => {
  const actual = await importOriginal<typeof PgModule>();
  class FakeClient implements FakePgClient {
    readonly config: Record<string, unknown>;
    ended = false;
    constructor(config: Record<string, unknown>) {
      this.config = config;
      pgMock.clients.push(this);
    }
    on(): void {}
    connect(): Promise<void> {
      return pgMock.state.connect(this);
    }
    end(): Promise<void> {
      this.ended = true;
      return pgMock.state.end(this);
    }
    query(input: unknown, values?: unknown): Promise<unknown> {
      return pgMock.state.query(this, input, values);
    }
  }
  return {
    ...actual,
    default: { ...actual.default, Client: FakeClient },
    Client: FakeClient,
  };
});

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    withIdentityStore: function withIdentityStore<Result>(
      connectionString: string,
      context: DbClientModule.WaitUntil,
      work: (store: DbClientModule.IdentityStore) => Promise<Result>,
      options?: LookupStoreOptions
    ) {
      identityStoreMock.calls.push(options);
      return actual.withIdentityStore(connectionString, context, work, options);
    },
  };
});

function waitUntilCollector(): {
  context: DbClientModule.WaitUntil;
  promises: Promise<unknown>[];
} {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

afterEach(() => {
  pgMock.reset();
  identityStoreMock.calls.length = 0;
  resetObservePersonalDomainSsoCache();
});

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

const SSO_ORGANIZATION = 'org_workos_pat';
const SSO_CONNECTION = 'conn_workos_pat';

function liveSso(connection = SSO_CONNECTION): UtsSsoResolveResponse {
  return {
    outcome: 'ok',
    appOrganizationId: '00000000-0000-4000-8000-000000000001',
    orgName: 'Org',
    workosOrganizationId: SSO_ORGANIZATION,
    workosConnectionIds: [connection],
    workosConnectionId: connection,
    verifiedDomains: [],
    enforcement: 'required',
  };
}

function ssoPatRow(overrides: Partial<PatRow> = {}): PatRow {
  return {
    ...patRow('pat-sso'),
    orgId: crypto.randomUUID(),
    ssoOrg: SSO_ORGANIZATION,
    ssoConnectionId: SSO_CONNECTION,
    ...overrides,
  };
}

describe('the credential hash lookup', () => {
  it('does not share a concurrent positive PAT lookup so revocation is observed', async () => {
    const limiter = lookupLimiter();
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    let calls = 0;
    let ownerSettled = false;
    const store = async (): Promise<PatRow | null> => {
      const call = calls;
      calls += 1;
      if (call === 0) {
        await gate;
        ownerSettled = true;
        return patRow('pat-1');
      }
      // A waiter must read the store only after the owner settled, so a revocation committed
      // in the meantime is visible.
      expect(ownerSettled).toBe(true);
      return patRow('pat-2');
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
    expect(calls).toBe(2);
    if (a.status === 'found' && b.status === 'found') {
      expect(a.record.patId).toBe('pat-1');
      expect(b.record.patId).toBe('pat-2');
      expect(a.record).not.toBe(b.record);
    } else {
      throw new Error('expected both lookups to find the PAT');
    }
    expect(limiter.leases.size).toBe(0);
    expect(limiter.inflight.size).toBe(0);
  });

  it('does not share a concurrent positive bot-key lookup so revocation is observed', async () => {
    const limiter = lookupLimiter();
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    let calls = 0;
    let ownerSettled = false;
    const store = async (): Promise<BotKeyRow | null> => {
      const call = calls;
      calls += 1;
      if (call === 0) {
        await gate;
        ownerSettled = true;
        return botKeyRow('bot-key-1');
      }
      expect(ownerSettled).toBe(true);
      return botKeyRow('bot-key-2');
    };
    const first = lookupBotKeyHash(HASH, store, 4, limiter, Date.now(), 'inference');
    const second = lookupBotKeyHash(HASH, store, 4, limiter, Date.now(), 'inference');
    expect(calls).toBe(1);
    expect(limiter.leases.size).toBe(2);

    resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(calls).toBe(2);
    if (a.status === 'found' && b.status === 'found') {
      expect(a.record.botKeyId).toBe('bot-key-1');
      expect(b.record.botKeyId).toBe('bot-key-2');
      expect(a.record).not.toBe(b.record);
    } else {
      throw new Error('expected both lookups to find the bot key');
    }
    expect(limiter.leases.size).toBe(0);
    expect(limiter.inflight.size).toBe(0);
  });

  it('coalesces a concurrent burst of live bucket lookups into two arrival-tracked waves', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      for (const kind of ['pat', 'bot'] as const) {
        const limiter = lookupLimiter();
        const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        let calls = 0;
        const waitForGate = async (call: number): Promise<void> => {
          if (call < gates.length) await gates[call]!.promise;
        };
        const run: () => Promise<UtsPatLookupResult | UtsBotKeyLookupResult> =
          kind === 'pat'
            ? () =>
                lookupPatHash(
                  HASH,
                  async () => {
                    const call = calls;
                    calls += 1;
                    await waitForGate(call);
                    return patRow(`pat-${call}`);
                  },
                  8,
                  limiter,
                  now
                )
            : () =>
                lookupBotKeyHash(
                  HASH,
                  async () => {
                    const call = calls;
                    calls += 1;
                    await waitForGate(call);
                    return botKeyRow(`bot-${call}`);
                  },
                  8,
                  limiter,
                  now
                );
        const burst = Array.from({ length: 5 }, run);
        expect(calls).toBe(1);

        gates[0]!.resolve();
        await vi.advanceTimersByTimeAsync(1);
        expect(calls).toBe(2);

        gates[1]!.resolve();
        await vi.advanceTimersByTimeAsync(1);
        const answers = await Promise.all(burst);
        expect(calls).toBe(2);
        expect(limiter.leases.size).toBe(0);
        expect(limiter.inflight.size).toBe(0);
        const ids = answers.map(answer => {
          if (answer.status !== 'found') throw new Error('expected every lookup to find a record');
          const record = answer.record;
          return 'patId' in record ? record.patId : record.botKeyId;
        });
        expect(ids).toEqual([`${kind}-0`, `${kind}-1`, `${kind}-1`, `${kind}-1`, `${kind}-1`]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares a positive wave only with waiters that arrived before its query started', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const limiter = lookupLimiter();
      const gates = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      let calls = 0;
      const store = async (): Promise<PatRow | null> => {
        const call = calls;
        calls += 1;
        if (call < gates.length) await gates[call]!.promise;
        return patRow(`pat-${call}`);
      };
      const first = lookupPatHash(HASH, store, 8, limiter, now);
      const beforeWaveTwo = [
        lookupPatHash(HASH, store, 8, limiter, now),
        lookupPatHash(HASH, store, 8, limiter, now),
      ];
      expect(calls).toBe(1);

      gates[0]!.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(2);

      // Arrives after wave two's query began, so it must not reuse that query's positive row.
      const afterWaveTwo = lookupPatHash(HASH, store, 8, limiter, now);

      gates[1]!.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(3);

      gates[2]!.resolve();
      await vi.advanceTimersByTimeAsync(1);
      const [a, b, c, d] = await Promise.all([first, ...beforeWaveTwo, afterWaveTwo]);
      expect(calls).toBe(3);
      const ids = [a, b, c, d].map(answer => {
        if (answer.status !== 'found') throw new Error('expected every lookup to find the PAT');
        return answer.record.patId;
      });
      expect(ids).toEqual(['pat-0', 'pat-1', 'pat-1', 'pat-2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands a queued wave-1 waiter to wave 2 after wave 2 leaves the live map', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const limiter = lookupLimiter();
      const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let calls = 0;
      const store = async (): Promise<PatRow | null> => {
        const call = calls;
        calls += 1;
        if (call < gates.length) await gates[call]!.promise;
        return patRow(`pat-${call}`);
      };
      const first = lookupPatHash(HASH, store, 8, limiter);
      const second = lookupPatHash(HASH, store, 8, limiter);
      await vi.advanceTimersByTimeAsync(2);
      const third = lookupPatHash(HASH, store, 8, limiter);
      expect(calls).toBe(1);

      await vi.advanceTimersByTimeAsync(61);
      gates[0]!.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(2);

      gates[1]!.resolve();
      await vi.advanceTimersByTimeAsync(5);

      await vi.advanceTimersByTimeAsync(57);
      const [a, b, c] = await Promise.all([first, second, third]);
      expect(calls).toBe(2);
      if (a.status === 'found' && b.status === 'found' && c.status === 'found') {
        expect(a.record.patId).toBe('pat-0');
        expect(b.record.patId).toBe('pat-1');
        expect(c.record.patId).toBe('pat-1');
      } else {
        throw new Error('expected every lookup to find the PAT');
      }
      expect(limiter.inflight.size).toBe(0);
      expect(limiter.leases.size).toBe(0);
      expect(limiter.chains?.size ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not accept a shared positive row after the waiter deadline', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const limiter = lookupLimiter();
      const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let calls = 0;
      const store = async (): Promise<PatRow | null> => {
        const call = calls;
        calls += 1;
        if (call < gates.length) await gates[call]!.promise;
        return patRow(`pat-${call}`);
      };
      const owner = lookupPatHash(HASH, store, 8, limiter);
      const early = lookupPatHash(HASH, store, 8, limiter);
      await vi.advanceTimersByTimeAsync(63);
      gates[0]!.resolve();
      await vi.advanceTimersByTimeAsync(38);
      expect(calls).toBe(1);
      expect((await owner).status).toBe('found');

      // A later arrival owns wave 2 and has a deadline 101 ms after the early waiter's own.
      const late = lookupPatHash(HASH, store, 8, limiter);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(26);

      // Jump past the early waiter's deadline without letting its final poll timer fire; wave 2
      // then publishes its positive row before that delayed timer resumes.
      vi.setSystemTime(now + 5010);
      gates[1]!.resolve();
      expect((await late).status).toBe('found');
      await vi.advanceTimersByTimeAsync(1);

      expect(await early).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
      expect(calls).toBe(2);
      expect(limiter.inflight.size).toBe(0);
      expect(limiter.leases.size).toBe(0);
      expect(limiter.chains?.size ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not share a positive row from a manually constructed slot without querySeq', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const limiter = lookupLimiter();
      const key = `pat_lookup::${HASH}`;
      const manualSlot: LookupInflight = { startedAt: now, done: false, outcome: undefined };
      limiter.inflight.set(key, manualSlot);
      let calls = 0;
      const waiter = lookupPatHash(
        HASH,
        async () => {
          calls += 1;
          return patRow('pat-fresh');
        },
        4,
        limiter,
        now
      );
      expect(calls).toBe(0);
      manualSlot.outcome = { status: 'row', row: patRow('pat-stale') };
      manualSlot.done = true;
      await vi.advanceTimersByTimeAsync(1);
      const answer = await waiter;
      expect(calls).toBe(1);
      if (answer.status !== 'found') throw new Error('expected the lookup to find the fresh PAT');
      expect(answer.record.patId).toBe('pat-fresh');
      expect(limiter.inflight.size).toBe(0);
      expect(limiter.leases.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds the wave-chain map when cancelled waiters never resume', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const limiter = lookupLimiter();
      const stalled = () => new Promise<PatRow | null>(() => undefined);
      const total = MAX_LOOKUP_CHAINS + 32;
      const hashes = Array.from({ length: total }, (_, index) =>
        (index + 1).toString(16).padStart(64, '0')
      );
      for (const hash of hashes) {
        void lookupPatHash(hash, stalled, total * 2 + 2, limiter, now);
        void lookupPatHash(hash, stalled, total * 2 + 2, limiter, now);
      }
      expect(limiter.chains?.size).toBe(MAX_LOOKUP_CHAINS);

      void lookupPatHash('f'.repeat(64), stalled, total * 2 + 2, limiter, now);
      expect(limiter.chains?.size).toBeLessThanOrEqual(MAX_LOOKUP_CHAINS);
      expect(limiter.chains?.size).toBe(MAX_LOOKUP_CHAINS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off exponentially while waiting on a stalled in-flight slot', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const limiter = lookupLimiter();
      const key = `pat_lookup::${HASH}`;
      const liveSlot = { startedAt: now, done: false, outcome: undefined };
      limiter.inflight.set(key, liveSlot);
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const waiter = lookupPatHash(HASH, async () => patRow(), 4, limiter, now);
      await vi.advanceTimersByTimeAsync(PAT_LOOKUP_DEADLINE_MS);
      expect(await waiter).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
      expect(timeoutSpy.mock.calls.length).toBeGreaterThan(0);
      expect(timeoutSpy.mock.calls.length).toBeLessThan(100);
      timeoutSpy.mockRestore();
      expect(limiter.inflight.get(key)).toBe(liveSlot);
      expect(limiter.leases.size).toBe(0);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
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

  it('replaces an abandoned in-flight slot and coalesces a negative result', async () => {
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
      return null;
    };
    const first = lookupPatHash(HASH, store, 4, limiter, now);
    const second = lookupPatHash(HASH, store, 4, limiter, now);
    expect(calls).toBe(1);

    resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(a).toEqual({ status: 'not_found' });
    expect(b).toEqual({ status: 'not_found' });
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

  it('passes the remaining lookup deadline to PAT and bot-key stores', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const limiter = lookupLimiter();
      const patBudgets: Array<number | undefined> = [];
      const botBudgets: Array<number | undefined> = [];
      expect(
        (
          await lookupPatHash(
            HASH,
            async (_hash, deadlineMs) => {
              patBudgets.push(deadlineMs);
              return patRow();
            },
            4,
            limiter,
            now
          )
        ).status
      ).toBe('found');
      expect(
        (
          await lookupBotKeyHash(
            HASH,
            async (_hash, deadlineMs) => {
              botBudgets.push(deadlineMs);
              return botKeyRow();
            },
            4,
            limiter,
            now
          )
        ).status
      ).toBe('found');
      expect(patBudgets).toEqual([PAT_LOOKUP_DEADLINE_MS]);
      expect(botBudgets).toEqual([PAT_LOOKUP_DEADLINE_MS]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes a reduced remaining deadline when a coalesced waiter falls back to its own lookup', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      for (const kind of ['pat', 'bot'] as const) {
        const limiter = lookupLimiter();
        const event = kind === 'pat' ? 'pat_lookup' : 'bot_key_lookup';
        limiter.inflight.set(`${event}::${HASH}`, {
          startedAt: now - 2000,
          done: false,
          outcome: undefined,
        });
        const budgets: Array<number | undefined> = [];
        const store = async (_hash: Uint8Array, deadlineMs?: number) => {
          budgets.push(deadlineMs);
          return null;
        };
        const pending =
          kind === 'pat'
            ? lookupPatHash(HASH, store, 4, limiter, now)
            : lookupBotKeyHash(HASH, store, 4, limiter, now);
        await vi.advanceTimersByTimeAsync(PAT_LOOKUP_DEADLINE_MS - 2000);
        expect(await pending).toEqual({ status: 'not_found' });
        expect(budgets).toEqual([2000]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes the post-store remaining budget to enforce-mode primary email lookup', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const row = patRow('pat-post-store-latency');
      const primaryEmailLookup = vi.fn(async () => 'alice@corp.example');
      const result = await lookupPatHash(
        HASH,
        async () => {
          vi.setSystemTime(now + 2000);
          return row;
        },
        4,
        lookupLimiter(),
        now,
        'target',
        async () => liveSso(),
        { personalDomainSsoMode: 'enforce', primaryEmailLookup }
      );
      expect(result).toEqual({ status: 'not_found' });
      expect(primaryEmailLookup).toHaveBeenCalledTimes(1);
      expect(primaryEmailLookup).toHaveBeenCalledWith(row.accountId, PAT_LOOKUP_DEADLINE_MS - 2000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns retryable unavailable without invoking checkRow when the store exhausts the deadline', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const row = patRow('pat-expired-after-store');
      const primaryEmailLookup = vi.fn(async () => 'alice@corp.example');
      const result = await lookupPatHash(
        HASH,
        async () => {
          vi.setSystemTime(now + PAT_LOOKUP_DEADLINE_MS);
          return row;
        },
        4,
        lookupLimiter(),
        now,
        'target',
        async () => liveSso(),
        { personalDomainSsoMode: 'enforce', primaryEmailLookup }
      );
      expect(result).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
      expect(primaryEmailLookup).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(JSON.stringify({ event: 'uts.pat_lookup.timed_out' }));
    } finally {
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  it('clamps the store budget and passes bounded deadlines to the identity store and pg', async () => {
    vi.useFakeTimers();
    try {
      const { context, promises } = waitUntilCollector();
      const cases: Array<[number | undefined, number]> = [
        [undefined, PAT_LOOKUP_DEADLINE_MS],
        [Number.NaN, PAT_LOOKUP_DEADLINE_MS],
        [Number.POSITIVE_INFINITY, PAT_LOOKUP_DEADLINE_MS],
        [PAT_LOOKUP_DEADLINE_MS * 4, PAT_LOOKUP_DEADLINE_MS],
        [0, 1],
        [-25, 1],
        [250, 250],
      ];
      const stores: Array<(hash: Uint8Array, deadlineMs?: number) => Promise<unknown>> = [
        identityStorePatLookup('unused', context),
        identityStoreBotKeyLookup('unused', context),
      ];
      for (const store of stores) {
        for (const [deadlineMs, expected] of cases) {
          identityStoreMock.calls.length = 0;
          pgMock.clients.length = 0;
          await store(HASH_BYTES, deadlineMs);
          expect(identityStoreMock.calls).toEqual([
            {
              connectionTimeoutMillis: expected,
              connectDeadlineMillis: expected,
              operationDeadlineMillis: expected,
            },
          ]);
          expect(pgMock.clients).toHaveLength(1);
          expect(pgMock.clients[0]?.config.connectionTimeoutMillis).toBe(expected);
        }
      }
      await Promise.all(promises);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a stalled connect by the lookup budget and closes the client', async () => {
    vi.useFakeTimers();
    try {
      for (const kind of ['pat', 'bot'] as const) {
        pgMock.reset();
        identityStoreMock.calls.length = 0;
        const { context, promises } = waitUntilCollector();
        pgMock.state.connect = () => new Promise<void>(() => undefined);
        const store: (hash: Uint8Array, deadlineMs?: number) => Promise<unknown> =
          kind === 'pat'
            ? identityStorePatLookup('unused', context)
            : identityStoreBotKeyLookup('unused', context);
        const pending = store(HASH_BYTES, 30);
        let state: 'pending' | 'fulfilled' | 'rejected' = 'pending';
        let failure: unknown;
        void pending.then(
          () => {
            state = 'fulfilled';
          },
          error => {
            state = 'rejected';
            failure = error;
          }
        );
        await vi.advanceTimersByTimeAsync(30);
        expect(state).toBe('rejected');
        expect(failure).toMatchObject({
          name: 'IdentityStoreError',
          failure: 'retryable',
          systemCode: 'ETIMEDOUT',
        });
        await Promise.all(promises);
        expect(pgMock.clients[0]?.ended).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds connect plus a stalled query by the remaining budget and closes the client', async () => {
    vi.useFakeTimers();
    try {
      for (const kind of ['pat', 'bot'] as const) {
        pgMock.reset();
        identityStoreMock.calls.length = 0;
        const { context, promises } = waitUntilCollector();
        pgMock.state.connect = () =>
          new Promise<void>(resolve => {
            setTimeout(resolve, 60);
          });
        pgMock.state.query = () => new Promise(() => undefined);
        const store: (hash: Uint8Array, deadlineMs?: number) => Promise<unknown> =
          kind === 'pat'
            ? identityStorePatLookup('unused', context)
            : identityStoreBotKeyLookup('unused', context);
        const pending = store(HASH_BYTES, 100);
        let state: 'pending' | 'fulfilled' | 'rejected' = 'pending';
        let failure: unknown;
        void pending.then(
          () => {
            state = 'fulfilled';
          },
          error => {
            state = 'rejected';
            failure = error;
          }
        );
        await vi.advanceTimersByTimeAsync(60);
        expect(pgMock.clients).toHaveLength(1);
        expect(pgMock.clients[0]?.ended).toBe(false);
        expect(state).toBe('pending');
        await vi.advanceTimersByTimeAsync(39);
        expect(state).toBe('pending');
        await vi.advanceTimersByTimeAsync(1);
        expect(state).toBe('rejected');
        expect(failure).toMatchObject({
          name: 'IdentityStoreError',
          failure: 'retryable',
          systemCode: 'ETIMEDOUT',
        });
        await Promise.all(promises);
        expect(pgMock.clients[0]?.ended).toBe(true);
        expect(identityStoreMock.calls).toEqual([
          {
            connectionTimeoutMillis: 100,
            connectDeadlineMillis: 100,
            operationDeadlineMillis: 100,
          },
        ]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the lease and closes the connection when a PAT or bot-key query stalls', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      for (const kind of ['pat', 'bot'] as const) {
        pgMock.reset();
        identityStoreMock.calls.length = 0;
        const { context, promises } = waitUntilCollector();
        pgMock.state.connect = () =>
          new Promise<void>(resolve => {
            setTimeout(resolve, 1000);
          });
        pgMock.state.query = () => new Promise(() => undefined);
        const limiter = lookupLimiter();
        const pending =
          kind === 'pat'
            ? lookupPatHash(HASH, identityStorePatLookup('unused', context), 4, limiter, now)
            : lookupBotKeyHash(HASH, identityStoreBotKeyLookup('unused', context), 4, limiter, now);
        await vi.advanceTimersByTimeAsync(PAT_LOOKUP_DEADLINE_MS);
        await Promise.resolve();
        expect(await pending).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
        expect(limiter.leases.size).toBe(0);
        expect(limiter.inflight.size).toBe(0);
        await Promise.all(promises);
        expect(pgMock.clients[0]?.ended).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('requires the original WorkOS connection of an org-bound PAT to be live', async () => {
    const row = ssoPatRow();
    let response: UtsSsoResolveResponse = liveSso();
    const calls: unknown[] = [];
    const sso: SsoAuthority = async input => {
      calls.push(input);
      return response;
    };
    const lookup = () =>
      lookupPatHash(HASH, async () => row, 4, lookupLimiter(), Date.now(), 'target', sso);

    expect((await lookup()).status).toBe('found');
    expect(calls).toEqual([{ kind: 'connection', workosConnectionId: SSO_CONNECTION }]);

    response = liveSso('conn_rotated');
    expect(await lookup()).toEqual({ status: 'not_found' });
    response = { outcome: 'not_found' };
    expect(await lookup()).toEqual({ status: 'not_found' });
    response = { outcome: 'misconfigured', reason: 'multiple_connections' };
    expect(await lookup()).toEqual({ status: 'not_found' });
  });

  it('fails closed as unavailable when the SSO authority cannot answer', async () => {
    const row = ssoPatRow();
    const retry: SsoAuthority = async () => ({ outcome: 'retry' });
    const throws: SsoAuthority = async () => {
      throw new Error('authority down');
    };
    for (const sso of [retry, throws]) {
      expect(
        await lookupPatHash(HASH, async () => row, 4, lookupLimiter(), Date.now(), 'target', sso)
      ).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
    }
  });

  it('answers unavailable when an SSO PAT has no connection or authority port', async () => {
    let calls = 0;
    const sso: SsoAuthority = async () => {
      calls += 1;
      return liveSso();
    };
    for (const row of [
      ssoPatRow({ ssoConnectionId: null }),
      { ...ssoPatRow(), ssoConnectionId: undefined },
    ]) {
      expect(
        await lookupPatHash(HASH, async () => row, 4, lookupLimiter(), Date.now(), 'target', sso)
      ).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
    }
    expect(calls).toBe(0);
    expect(
      await lookupPatHash(HASH, async () => ssoPatRow(), 4, lookupLimiter(), Date.now(), 'target')
    ).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
  });

  it('keeps a timed-out lookup lease until its SSO authority read settles', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const limiter = lookupLimiter();
      const ssoWork = Promise.withResolvers<UtsSsoResolveResponse>();
      const sso: SsoAuthority = () => ssoWork.promise;
      const pending = lookupPatHash(
        HASH,
        async () => {
          await new Promise(resolve => setTimeout(resolve, 2000));
          return ssoPatRow();
        },
        1,
        limiter,
        now,
        'target',
        sso
      );
      await vi.advanceTimersByTimeAsync(2000);
      expect(limiter.leases.size).toBe(1);
      await vi.advanceTimersByTimeAsync(PAT_LOOKUP_DEADLINE_MS - 2000);
      expect(await pending).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
      expect(limiter.inflight.size).toBe(0);
      expect(
        await lookupPatHash(
          HASH,
          async () => ssoPatRow(),
          1,
          limiter,
          now + PAT_LOOKUP_DEADLINE_MS,
          'target',
          sso
        )
      ).toEqual({ status: 'rate_limited', retryAfterSeconds: 1 });
      ssoWork.resolve(liveSso());
      await ssoWork.promise;
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
      expect(limiter.leases.size).toBe(0);
      expect(
        await lookupPatHash(
          HASH,
          async () => ssoPatRow(),
          1,
          limiter,
          now + PAT_LOOKUP_DEADLINE_MS,
          'target',
          sso
        )
      ).toEqual(expect.objectContaining({ status: 'found' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases a timed-out lookup lease as soon as its store settles', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const limiter = lookupLimiter();
      const work = Promise.withResolvers<PatRow | null>();
      const timedOut = lookupPatHash(HASH, () => work.promise, 1, limiter, now);
      await vi.advanceTimersByTimeAsync(PAT_LOOKUP_DEADLINE_MS);
      expect(await timedOut).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
      work.resolve(null);
      await work.promise;
      expect(limiter.leases.size).toBe(0);
      expect(limiter.inflight.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips the SSO authority for personal and non-SSO org PATs', async () => {
    let calls = 0;
    const sso: SsoAuthority = async () => {
      calls += 1;
      return liveSso();
    };
    const personal = patRow();
    const nonSsoOrg = {
      ...patRow(),
      orgId: crypto.randomUUID(),
      ssoOrg: null,
      ssoConnectionId: null,
    };
    for (const row of [personal, nonSsoOrg]) {
      expect(
        (await lookupPatHash(HASH, async () => row, 4, lookupLimiter(), Date.now(), 'target', sso))
          .status
      ).toBe('found');
    }
    expect(calls).toBe(0);
  });

  it('accepts exactly the hashes the request contract accepts', async () => {
    expect(PAT_HASH_PATTERN.test(HASH)).toBe(true);
    const hashes = [
      HASH,
      '0'.repeat(64),
      'f'.repeat(64),
      HASH.slice(1),
      `${HASH}0`,
      HASH.toUpperCase(),
      'g'.repeat(64),
    ];
    for (const hash of hashes) {
      let storeCalled = false;
      const result = await lookupPatHash(
        hash,
        async () => {
          storeCalled = true;
          return null;
        },
        4,
        lookupLimiter()
      );
      const accepted = PatHashSchema.safeParse(hash).success;
      expect(PAT_HASH_PATTERN.test(hash), hash).toBe(accepted);
      expect(storeCalled, hash).toBe(accepted);
      expect(result).toEqual({ status: 'not_found' });
    }
  });

  /**
   * Observe-mode PAT probes reuse the shared by-domain observe cache and single-flight coalescing,
   * and still keep enforce-mode reads live and fail closed.
   */
  it('reuses observe-mode domain SSO cache and coalesces concurrent PAT probes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const row = { ...patRow('pat-observe-cache'), primaryEmail: 'alice@cache.example' };
      const gate = Promise.withResolvers<UtsSsoResolveResponse>();
      const started = Promise.withResolvers<void>();
      const sso = vi.fn(async () => {
        started.resolve();
        return await gate.promise;
      });
      const first = lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'observe' }
      );
      await started.promise;
      const second = lookupPatHash(
        'cd'.repeat(32),
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'observe' }
      );
      gate.resolve(liveSso());
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult.status).toBe('found');
      expect(secondResult.status).toBe('found');
      expect(sso).toHaveBeenCalledTimes(1);

      const cachedSso = vi.fn(async () => {
        throw new Error('observe cache should avoid a live lookup');
      });
      const cached = await lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        cachedSso,
        { personalDomainSsoMode: 'observe' }
      );
      expect(cached.status).toBe('found');
      expect(cachedSso).not.toHaveBeenCalled();

      const allowSso = vi.fn<SsoAuthority>(async () => ({ ...liveSso(), enforcement: 'off' }));
      const enforceWarm = await lookupPatHash(
        HASH,
        async () => ({ ...row, primaryEmail: 'alice@enforce.example' }),
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        allowSso,
        { personalDomainSsoMode: 'observe' }
      );
      expect(enforceWarm.status).toBe('found');
      expect(allowSso).toHaveBeenCalledTimes(1);

      const liveRequired: SsoAuthority = async () => liveSso();
      const enforced = await lookupPatHash(
        HASH,
        async () => patRow('pat-enforce-live'),
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        liveRequired,
        {
          personalDomainSsoMode: 'enforce',
          primaryEmailLookup: async () => 'alice@enforce.example',
        }
      );
      expect(enforced).toEqual({ status: 'not_found' });
    } finally {
      warn.mockRestore();
    }
  });

  it('backs off observe-mode PAT domain probes after a timeout', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const row = { ...patRow('pat-observe-backoff'), primaryEmail: 'alice@backoff.example' };
      const stalled = Promise.withResolvers<UtsSsoResolveResponse>();
      const sso = vi.fn(async () => await stalled.promise);
      const first = lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'observe', observeTimeoutMs: 20 }
      );
      await vi.advanceTimersByTimeAsync(20);
      expect((await first).status).toBe('found');
      expect(sso).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_timeout',
        flow: 'pat_lookup',
        timeoutMs: 20,
      });

      warn.mockClear();
      const liveSsoSpy = vi.fn(async () => liveSso());
      const second = await lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        liveSsoSpy,
        { personalDomainSsoMode: 'observe' }
      );
      expect(second.status).toBe('found');
      expect(liveSsoSpy).not.toHaveBeenCalled();
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_unavailable',
        flow: 'pat_lookup',
      });
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('checks personal PAT primary-email domain SSO honoring mode (observe logs and allows, enforce blocks)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const domainRequests: Array<{ domain: string; options?: Parameters<SsoAuthority>[1] }> = [];
    const sso: SsoAuthority = async (input, options) => {
      if (input.kind === 'domain') domainRequests.push({ domain: input.domain, options });
      return liveSso();
    };
    const row = patRow('pat-personal-domain');
    const primaryEmailLookup = vi.fn(async () => 'alice@corp.example');
    try {
      const observed = await lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'observe', primaryEmailLookup }
      );
      expect(observed.status).toBe('found');
      expect(domainRequests).toHaveLength(1);
      expect(domainRequests[0]?.domain).toBe('corp.example');
      expect(domainRequests[0]?.options?.allowCachedDomainMiss).toBe(true);
      expect(primaryEmailLookup).toHaveBeenCalledWith(row.accountId, expect.any(Number));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'pat_lookup',
        mode: 'observe',
        hasProof: false,
      });

      warn.mockClear();
      domainRequests.length = 0;
      const enforced = await lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'enforce', primaryEmailLookup }
      );
      expect(enforced).toEqual({ status: 'not_found' });
      expect(domainRequests).toHaveLength(1);
      expect(domainRequests[0]?.domain).toBe('corp.example');
      expect(domainRequests[0]?.options?.allowCachedDomainMiss).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'pat_lookup',
        mode: 'enforce',
        hasProof: false,
      });

      warn.mockClear();
      const failingEmailLookup = async () => {
        throw new Error('replica hiccup');
      };
      const observedOnLookupFailure = await lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'observe', primaryEmailLookup: failingEmailLookup }
      );
      expect(observedOnLookupFailure.status).toBe('found');
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_unavailable',
        flow: 'pat_lookup',
        mode: 'observe',
      });

      const enforcedOnLookupFailure = await lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'enforce', primaryEmailLookup: failingEmailLookup }
      );
      expect(enforcedOnLookupFailure).toMatchObject({ status: 'unavailable' });

      // Throwing SSO authority in observe mode admits the personal PAT (never 503); enforce fails closed.
      warn.mockClear();
      resetObservePersonalDomainSsoCache();
      const throwingSso: SsoAuthority = async () => {
        throw new Error('web sso outage');
      };
      const observedThrowing = await lookupPatHash(
        HASH,
        async () => ({ ...row, primaryEmail: 'alice@corp.example' }),
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        throwingSso,
        { personalDomainSsoMode: 'observe' }
      );
      expect(observedThrowing.status).toBe('found');
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_unavailable',
        flow: 'pat_lookup',
        mode: 'observe',
      });

      const enforcedThrowing = await lookupPatHash(
        HASH,
        async () => ({ ...row, primaryEmail: 'alice@corp.example' }),
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        throwingSso,
        { personalDomainSsoMode: 'enforce' }
      );
      expect(enforcedThrowing).toMatchObject({ status: 'unavailable' });

      // Slow/hanging SSO authority in observe mode never hits the 5s lookup deadline:
      // 1) With waitUntil, lookupPatHash returns found immediately without waiting on SSO.
      warn.mockClear();
      resetObservePersonalDomainSsoCache();
      const slowGate = Promise.withResolvers<UtsSsoResolveResponse>();
      const slowSso: SsoAuthority = () => slowGate.promise;
      const collector = waitUntilCollector();
      const observedBg = await lookupPatHash(
        HASH,
        async () => ({ ...row, primaryEmail: 'alice@corp.example' }),
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        slowSso,
        { personalDomainSsoMode: 'observe', waitUntil: collector.context, observeTimeoutMs: 20 }
      );
      expect(observedBg.status).toBe('found');
      expect(collector.promises).toHaveLength(1);
      await Promise.all(collector.promises);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_timeout',
        flow: 'pat_lookup',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
        timeoutMs: 20,
      });

      // 2) Without waitUntil, observe mode bounds the probe under observeTimeoutMs and still admits.
      warn.mockClear();
      resetObservePersonalDomainSsoCache();
      const observedBounded = await lookupPatHash(
        HASH,
        async () => ({ ...row, primaryEmail: 'alice@corp.example' }),
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        slowSso,
        { personalDomainSsoMode: 'observe', observeTimeoutMs: 20 }
      );
      expect(observedBounded.status).toBe('found');
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_timeout',
        flow: 'pat_lookup',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
        timeoutMs: 20,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('aborts the observe-mode domain authority fetch on timeout and never starts it after a late email lookup', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const row = { ...patRow('pat-observe-timeout'), primaryEmail: 'alice@corp.example' };
      const seen: Array<
        { allowCachedDomainMiss?: boolean; signal?: AbortSignal; timeoutMs?: number } | undefined
      > = [];
      const gate = Promise.withResolvers<UtsSsoResolveResponse>();
      const sso: SsoAuthority = async (_input, options) => {
        seen.push(options);
        return await gate.promise;
      };
      const collector = waitUntilCollector();
      const observed = await lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'observe', waitUntil: collector.context, observeTimeoutMs: 20 }
      );
      expect(observed.status).toBe('found');
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.timeoutMs).toBe(20);
      expect(seen[0]?.allowCachedDomainMiss).toBe(true);
      expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
      expect(seen[0]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(20);
      await Promise.all(collector.promises);
      expect(seen[0]?.signal?.aborted).toBe(true);
      const reason: unknown = seen[0]?.signal?.reason;
      expect(reason).toBeInstanceOf(Error);
      expect((reason as Error).name).toBe('TimeoutError');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_timeout',
        flow: 'pat_lookup',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
        timeoutMs: 20,
      });

      warn.mockClear();
      const lateEmail = Promise.withResolvers<string | null>();
      const lateSso = vi.fn(async () => liveSso());
      const lateCollector = waitUntilCollector();
      const lateObserved = await lookupPatHash(
        HASH,
        async () => patRow('pat-observe-late-email'),
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        lateSso,
        {
          personalDomainSsoMode: 'observe',
          waitUntil: lateCollector.context,
          observeTimeoutMs: 20,
          primaryEmailLookup: () => lateEmail.promise,
        }
      );
      expect(lateObserved.status).toBe('found');
      await vi.advanceTimersByTimeAsync(20);
      await Promise.all(lateCollector.promises);
      expect(lateSso).not.toHaveBeenCalled();
      lateEmail.resolve('alice@corp.example');
      await vi.advanceTimersByTimeAsync(0);
      expect(lateSso).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_timeout',
        flow: 'pat_lookup',
        mode: 'observe',
        timeoutMs: 20,
      });
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('reports the configured observe timeout when wall time advances before the probe starts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let tick = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      tick += 1;
      return tick;
    });
    try {
      resetObservePersonalDomainSsoCache();
      const row = {
        ...patRow('pat-observe-scheduling-gap'),
        primaryEmail: 'alice@scheduling-gap.example',
      };
      const slowGate = Promise.withResolvers<UtsSsoResolveResponse>();
      const slowSso: SsoAuthority = () => slowGate.promise;
      const observed = await lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        slowSso,
        { personalDomainSsoMode: 'observe', observeTimeoutMs: 20 }
      );
      expect(observed.status).toBe('found');
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_timeout',
        flow: 'pat_lookup',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
        timeoutMs: 20,
      });
    } finally {
      nowSpy.mockRestore();
      warn.mockRestore();
    }
  });

  it('classifies an expired observe deadline before the authority fetch starts as a timeout', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const row = { ...patRow('pat-observe-expired'), primaryEmail: 'alice@corp.example' };
      const sso = vi.fn(async () => liveSso());
      const collector = waitUntilCollector();
      const observed = await lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'observe', waitUntil: collector.context, observeTimeoutMs: 0 }
      );
      expect(observed.status).toBe('found');
      await Promise.all(collector.promises);
      expect(sso).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_timeout',
        flow: 'pat_lookup',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
        timeoutMs: 0,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('emits no observe timeout when there is no email or domain lookup to run', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const row = { ...patRow('pat-observe-no-work'), primaryEmail: null };
      const sso = vi.fn(async () => liveSso());
      const collector = waitUntilCollector();
      const observed = await lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'observe', waitUntil: collector.context, observeTimeoutMs: 0 }
      );
      expect(observed.status).toBe('found');
      await Promise.all(collector.promises);
      expect(sso).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('classifies an authority TimeoutError as a timeout and skips email lookup past the deadline', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const row = { ...patRow('pat-observe-inner-timeout'), primaryEmail: 'alice@corp.example' };
      const timeout = new Error('authority timed out');
      timeout.name = 'TimeoutError';
      const sso: SsoAuthority = async () => {
        throw timeout;
      };
      const collector = waitUntilCollector();
      const observed = await lookupPatHash(
        HASH,
        async () => row,
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'observe', waitUntil: collector.context, observeTimeoutMs: 50 }
      );
      expect(observed.status).toBe('found');
      await Promise.all(collector.promises);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_timeout',
        flow: 'pat_lookup',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
        timeoutMs: 50,
      });

      warn.mockClear();
      const emailLookup = vi.fn(async () => 'alice@corp.example');
      const expiredSso = vi.fn(async () => liveSso());
      const expiredCollector = waitUntilCollector();
      const expired = await lookupPatHash(
        HASH,
        async () => patRow('pat-observe-expired-email'),
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        expiredSso,
        {
          personalDomainSsoMode: 'observe',
          waitUntil: expiredCollector.context,
          observeTimeoutMs: 0,
          primaryEmailLookup: emailLookup,
        }
      );
      expect(expired.status).toBe('found');
      await Promise.all(expiredCollector.promises);
      expect(emailLookup).not.toHaveBeenCalled();
      expect(expiredSso).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_timeout',
        flow: 'pat_lookup',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
        timeoutMs: 0,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('reuses primary_email from the PAT lookup row without a second account query', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const databaseRow = {
      pat_id: '00000000-0000-4000-8000-000000000002',
      account_id: 'oauth/pat-lookup',
      audience: 'kilo-gateway',
      scope: 'kilo-gateway:inference',
      scopes: ['kilo-gateway:inference'],
      org_id: null,
      sso_organization_id: null,
      sso_connection_id: null,
      expires_at: new Date(Date.now() + 86_400_000),
      primary_email: 'alice@corp.example',
    };
    pgMock.state.query = async (_client, input) => {
      queries.push(input as { text: string; values: unknown[] });
      return { command: 'SELECT', rowCount: 1, rows: [databaseRow] };
    };
    const sso: SsoAuthority = async () => liveSso();
    try {
      const observeCollector = waitUntilCollector();
      const observeEmailLookup = vi.fn(async () => 'fallback@corp.example');
      const observed = await lookupPatHash(
        HASH,
        identityStorePatLookup('unused', observeCollector.context),
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'observe', primaryEmailLookup: observeEmailLookup }
      );
      expect(observed.status).toBe('found');
      expect(observeEmailLookup).not.toHaveBeenCalled();
      expect(queries).toEqual([
        expect.objectContaining({ text: expect.stringContaining('uts.lookup_pat_v4($1)') }),
      ]);
      await Promise.all(observeCollector.promises);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'pat_lookup',
        mode: 'observe',
      });

      warn.mockClear();
      queries.length = 0;
      const enforceCollector = waitUntilCollector();
      const enforceEmailLookup = vi.fn(async () => 'alice@corp.example');
      const enforced = await lookupPatHash(
        HASH,
        identityStorePatLookup('unused', enforceCollector.context),
        4,
        lookupLimiter(),
        Date.now(),
        'target',
        sso,
        { personalDomainSsoMode: 'enforce', primaryEmailLookup: enforceEmailLookup }
      );
      expect(enforced).toEqual({ status: 'not_found' });
      expect(enforceEmailLookup).not.toHaveBeenCalled();
      expect(queries).toHaveLength(1);
      await Promise.all(enforceCollector.promises);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'pat_lookup',
        mode: 'enforce',
      });
    } finally {
      warn.mockRestore();
    }
  });
});
