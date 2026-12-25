import { BUNDLE_DENIED_REASONS } from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { DENIAL_DISPATCH_LEASE_MS, DENIAL_OBJECT_DEADLINE_MS } from '../../src/constants';
import {
  DB_MIGRATION_LEASE_DENIAL_REASONS,
  DEPLOY_TOKEN_DENIAL_REASONS,
  DenialBuffer,
  DenialSchema,
  HIGH_CARDINALITY_DENIAL_REASONS,
  clearDenialBuffers,
  recordDenial,
  DenialCountsSchema,
  GITHUB_APP_TOKEN_DENIAL_REASONS,
  MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE,
  MAX_ISOLATE_DISTINCT_PER_MINUTE,
  MAX_OVERFLOW_KEYS,
  OVERFLOW_ACTOR,
  OVERFLOW_KEY_GLOB,
  OVERFLOW_KEY_PREFIX,
  TOKEN_DENIED_REASONS,
  collapsedOverflowDenial,
  denialKey,
  isHighCardinalityDenial,
  isOverflowKey,
  overflowBucketPrefix,
  overflowBucketRange,
  overflowDenial,
  overflowKey,
  type Denial,
  type DenialCount,
  type DeployTokenDenial,
} from '../../src/audit/denials';
import type { Env, StsConfig } from '../../src/env';

/** One representative denial per overflow bucket (channel, kind, operation, reason). */
function allOverflowBuckets(): Denial[] {
  const buckets: Denial[] = [];
  for (const channel of ['http', 'worker-binding'] as const) {
    for (const reason of BUNDLE_DENIED_REASONS)
      buckets.push({ channel, reason, actor: 'x', claims: {} });
    for (const reason of TOKEN_DENIED_REASONS)
      buckets.push({ kind: 'token', channel, reason, actor: 'x', claims: {} });
    for (const reason of GITHUB_APP_TOKEN_DENIAL_REASONS)
      buckets.push({ kind: 'github_app_token', channel, reason, actor: 'x', claims: {} });
    for (const operation of ['create', 'revoke'] as const) {
      for (const reason of DEPLOY_TOKEN_DENIAL_REASONS)
        buckets.push({ kind: 'deploy_token', channel, reason, operation, actor: 'x', claims: {} });
      for (const reason of DB_MIGRATION_LEASE_DENIAL_REASONS)
        buckets.push({
          kind: 'db_migration_lease',
          channel,
          reason,
          operation,
          actor: 'x',
          claims: {},
        });
    }
  }
  return buckets;
}

async function fillNamedSlots(add: (denial: Denial) => Promise<void> | null): Promise<void> {
  for (let actor = 0; actor < 5; actor += 1) {
    for (let index = 0; index < 20; index += 1) {
      await add({ ...replayed(`named-${actor}-${index}`), actor: `named-actor-${actor}` });
    }
  }
}

function replayed(ref: string): Denial {
  return {
    channel: 'http',
    reason: 'identity_rejected',
    actor: 'ci-configured',
    claims: { provider: 'github', repository_id: '999', ref },
  };
}

const FIRST = '2026-11-25T12:00';
const SECOND = '2026-11-25T12:01';

async function settlesWithin(hop: Promise<unknown>, ms: number): Promise<boolean> {
  const outcome = await Promise.race([
    hop.then(
      () => true,
      () => true
    ),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms)),
  ]);
  return outcome;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function denialRecordingHarness(record: (counts: DenialCount[]) => Promise<unknown>) {
  const env = {
    STS_ENVIRONMENT: 'development',
    STS_ISSUER: 'https://sts.sts-test.invalid',
    STS_DENIAL_DO: { getByName: () => ({ record }) },
  } as unknown as Env;
  const config = {
    environment: 'test-denial-recording',
    jurisdiction: 'none',
  } as unknown as StsConfig;
  return { env, config };
}

function buffer() {
  let clock = Date.parse('2026-11-25T12:00:10.000Z');
  let failing = false;
  const sent: DenialCount[][] = [];
  const failed: DenialCount[][] = [];
  const instance = new DenialBuffer(() => clock);
  const send = async (counts: DenialCount[]) => {
    if (failing) {
      failed.push(counts.map(count => ({ ...count })));
      throw new Error('denial object unavailable');
    }
    sent.push(counts.map(count => ({ ...count })));
  };
  return {
    add: (denial: Denial) => instance.add(send, denial),
    sent,
    failed,
    fail: (value: boolean) => {
      failing = value;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('denial overflow key contract', () => {
  it('keeps exact persisted key shapes and half-open bucket ranges for every bucket', () => {
    const buckets = allOverflowBuckets();
    expect(buckets).toHaveLength(MAX_OVERFLOW_KEYS);
    expect(OVERFLOW_KEY_GLOB).toBe(`${OVERFLOW_KEY_PREFIX}*`);
    expect(OVERFLOW_ACTOR).toBe('overflow');

    const actor = 'actor:with:colons';
    const keys = buckets.map(bucket => overflowKey({ ...bucket, actor }));
    expect(new Set(keys).size).toBe(keys.length);

    for (const [index, bucket] of buckets.entries()) {
      const denial: Denial = { ...bucket, actor };
      const key = keys[index];
      const prefix = overflowBucketPrefix(denial);
      const range = overflowBucketRange(denial);

      expect(prefix).toBe(key.slice(0, key.length - actor.length));
      expect(range).toEqual({ start: prefix, end: `${prefix.slice(0, -1)};` });
      expect(key >= range.start && key < range.end).toBe(true);
      expect(isOverflowKey(key)).toBe(true);
      expect(isOverflowKey(`collapsed:${prefix}${actor}`)).toBe(false);

      for (const otherKey of keys) {
        if (otherKey === key) continue;
        expect(otherKey < range.start || otherKey >= range.end).toBe(true);
      }

      const collapsed = collapsedOverflowDenial(denial);
      expect(collapsed).toMatchObject({
        channel: denial.channel,
        actor: OVERFLOW_ACTOR,
        claims: {},
      });
      expect(overflowKey(collapsed)).toBe(`${prefix}${OVERFLOW_ACTOR}`);
    }

    const bundleBase = {
      channel: 'http' as const,
      reason: 'identity_rejected' as const,
      actor: 'ci',
      claims: {},
    };
    expect(overflowKey(bundleBase)).toBe('overflow:http:identity_rejected:ci');
    expect(overflowKey({ ...bundleBase, kind: 'bundle' as const })).toBe(
      'overflow:http:identity_rejected:ci'
    );
    expect(overflowKey({ ...bundleBase, kind: 'token' as const })).toBe(
      'overflow:http:token:identity_rejected:ci'
    );
    expect(overflowKey({ ...bundleBase, kind: 'github_app_token' as const })).toBe(
      'overflow:http:github_app_token:identity_rejected:ci'
    );
    expect(
      overflowKey({
        ...bundleBase,
        kind: 'deploy_token' as const,
        operation: 'revoke' as const,
      })
    ).toBe('overflow:http:deploy_token:revoke:identity_rejected:ci');
    expect(
      overflowKey({
        ...bundleBase,
        kind: 'db_migration_lease' as const,
        operation: 'create' as const,
      })
    ).toBe('overflow:http:db_migration_lease:create:identity_rejected:ci');
  });

  it('derives high-cardinality rules from the kind contract and rejects unknown kinds', () => {
    expect(HIGH_CARDINALITY_DENIAL_REASONS).toEqual({
      unknown_workload: true,
      unknown_scope: true,
      unknown_token: true,
      unknown_lease: true,
      not_owner: true,
      other_run: true,
    });
    expect(isHighCardinalityDenial(replayed('refs/heads/main'))).toBe(false);
    expect(
      isHighCardinalityDenial({
        channel: 'http',
        reason: 'unknown_workload',
        actor: 'x',
        claims: {},
      })
    ).toBe(true);
    expect(
      isHighCardinalityDenial({
        kind: 'token',
        channel: 'http',
        reason: 'unknown_scope',
        actor: 'x',
        claims: {},
      })
    ).toBe(true);
    expect(
      isHighCardinalityDenial({
        kind: 'token',
        channel: 'http',
        reason: 'unknown_workload',
        actor: 'x',
        claims: {},
      })
    ).toBe(true);
    expect(
      isHighCardinalityDenial({
        kind: 'deploy_token',
        channel: 'http',
        reason: 'not_owner',
        actor: 'x',
        claims: {},
      })
    ).toBe(true);
    expect(
      isHighCardinalityDenial({
        kind: 'github_app_token',
        channel: 'http',
        reason: 'unknown_workload',
        actor: 'x',
        claims: {},
      })
    ).toBe(true);
    expect(
      isHighCardinalityDenial({
        kind: 'github_app_token',
        channel: 'http',
        reason: GITHUB_APP_TOKEN_DENIAL_REASONS[0],
        actor: 'x',
        claims: {},
      })
    ).toBe(false);
    expect(
      isHighCardinalityDenial({
        kind: 'db_migration_lease',
        channel: 'http',
        reason: 'unknown_lease',
        actor: 'x',
        claims: {},
      })
    ).toBe(true);

    // Legacy bundle rows omit kind; CI rows may omit operation.
    expect(DenialSchema.safeParse(replayed('refs/heads/main')).success).toBe(true);
    const leaseRow = {
      kind: 'db_migration_lease' as const,
      channel: 'http' as const,
      reason: DB_MIGRATION_LEASE_DENIAL_REASONS[0],
      actor: 'x',
      claims: {},
    };
    expect(DenialSchema.safeParse(leaseRow).success).toBe(true);

    const unknown = {
      kind: 'unknown_kind',
      channel: 'http',
      reason: 'unknown_workload',
      actor: 'x',
      claims: {},
    } as unknown as Denial;
    expect(DenialSchema.safeParse(unknown).success).toBe(false);
    expect(() => denialKey(unknown)).toThrow(/unknown denial kind: unknown_kind/);
    expect(() => overflowBucketPrefix(unknown)).toThrow(/unknown denial kind: unknown_kind/);
    expect(() => overflowDenial(unknown)).toThrow(/unknown denial kind: unknown_kind/);
    expect(() => isHighCardinalityDenial(unknown)).toThrow(/unknown denial kind: unknown_kind/);
  });
});

describe('isolate denial buffer', () => {
  it('sends one record per distinct denial per minute and counts the replays', async () => {
    const subject = buffer();
    const hops = Array.from({ length: 50 }, () => subject.add(replayed('refs/heads/main')));
    const sentHops = hops.filter((hop): hop is Promise<void> => hop !== null);
    expect(sentHops).toHaveLength(1);
    await Promise.all(sentHops);
    expect(subject.sent).toEqual([
      [{ denial: replayed('refs/heads/main'), count: 1, overflow: false, minute: FIRST }],
    ]);

    subject.advance(60_000);
    await subject.add(replayed('refs/heads/other'));
    expect(subject.sent[1]).toEqual([
      { denial: replayed('refs/heads/main'), count: 49, overflow: false, minute: FIRST },
      { denial: replayed('refs/heads/other'), count: 1, overflow: false, minute: SECOND },
    ]);
  });

  it('carries ended counts on the next hop even when the new denial is a repeat', async () => {
    const subject = buffer();
    await subject.add(replayed('refs/heads/main'));
    expect(subject.add(replayed('refs/heads/main'))).toBeNull();
    subject.advance(60_000);
    await subject.add(replayed('refs/heads/main'));
    expect(subject.sent[1]).toEqual([
      { denial: replayed('refs/heads/main'), count: 1, overflow: false, minute: FIRST },
      { denial: replayed('refs/heads/main'), count: 1, overflow: false, minute: SECOND },
    ]);
  });

  it('counts distinct denials past the per-actor limit as that actor’s overflow record', async () => {
    const subject = buffer();
    for (let index = 0; index < MAX_ISOLATE_DISTINCT_PER_MINUTE + 10; index += 1) {
      await subject.add(replayed(`refs/heads/branch-${index}`));
    }
    // One actor holds at most 20 named rows a minute; the rest is its own overflow row.
    expect(subject.sent).toHaveLength(21);
    expect(subject.sent.at(-1)).toEqual([
      {
        denial: {
          channel: 'http',
          reason: 'identity_rejected',
          actor: 'ci-configured',
          claims: {},
        },
        count: 1,
        overflow: true,
        minute: FIRST,
      },
    ]);
    subject.advance(60_000);
    await subject.add(replayed('refs/heads/next'));
    const ended = subject.sent.at(-1)?.find(entry => entry.overflow);
    expect(ended?.count).toBe(MAX_ISOLATE_DISTINCT_PER_MINUTE + 10 - 20 - 1);
  });

  it('keeps a second actor’s denials named while a first actor floods distinct keys', async () => {
    const subject = buffer();
    for (let index = 0; index < 40; index += 1) {
      await subject.add(replayed(`refs/heads/branch-${index}`));
    }
    const other: Denial = { ...replayed('refs/heads/other'), actor: 'other-workload' };
    await subject.add(other);
    expect(subject.sent.at(-1)).toEqual([
      { denial: other, count: 1, overflow: false, minute: FIRST },
    ]);
    // Caller-chosen ids never take a named row: an unknown scope counts as its actor's overflow.
    const probe: Denial = {
      kind: 'token',
      channel: 'http',
      reason: 'unknown_scope',
      actor: 'other-workload',
      audience: 'sts',
      scope: 'invented',
      claims: {},
    };
    await subject.add(probe);
    expect(subject.sent.at(-1)).toEqual([
      {
        denial: {
          kind: 'token',
          channel: 'http',
          reason: 'unknown_scope',
          actor: 'other-workload',
          claims: {},
        },
        count: 1,
        overflow: true,
        minute: FIRST,
      },
    ]);
  });

  it('keeps every named slot available after unknown workloads', async () => {
    const subject = buffer();
    for (let i = 0; i < MAX_ISOLATE_DISTINCT_PER_MINUTE; i += 1) {
      await subject.add({ ...replayed(`unknown-${i}`), reason: 'unknown_workload' });
    }
    for (let i = 0; i < MAX_ISOLATE_DISTINCT_PER_MINUTE; i += 1) {
      await subject.add({ ...replayed(`named-${i}`), actor: `actor-${Math.floor(i / 20)}` });
    }
    expect(subject.sent.flat().filter(entry => !entry.overflow)).toHaveLength(
      MAX_ISOLATE_DISTINCT_PER_MINUTE
    );
  });

  it('runs one send in flight and carries concurrent denials on the next hop', async () => {
    const instance = new DenialBuffer(() => Date.parse('2026-11-25T12:00:10.000Z'));
    const earlier = Promise.withResolvers<void>();
    const first = instance.add(() => earlier.promise, replayed('first'));
    // While the first hop runs, a concurrent denial is only counted — no second hop races it.
    expect(
      instance.add(async () => {
        throw new Error('must not run concurrently');
      }, replayed('second'))
    ).toBeNull();
    earlier.resolve();
    await first;
    const batches: DenialCount[][] = [];
    await instance.add(async counts => {
      batches.push(counts);
    }, replayed('third'));
    expect(batches).toEqual([
      [
        { denial: replayed('second'), count: 1, overflow: false, minute: FIRST },
        { denial: replayed('third'), count: 1, overflow: false, minute: FIRST },
      ],
    ]);
  });

  it('counts overflow per channel, not per reason alone', async () => {
    const subject = buffer();
    for (let index = 0; index < MAX_ISOLATE_DISTINCT_PER_MINUTE; index += 1) {
      await subject.add({ ...replayed(`refs/heads/branch-${index}`), actor: `actor-${index}` });
    }
    await subject.add(replayed('refs/heads/http-overflow'));
    const workerDenial: Denial = {
      channel: 'worker-binding',
      reason: 'identity_rejected',
      actor: 'web',
      claims: {},
    };
    await subject.add(workerDenial);
    expect(subject.add(replayed('refs/heads/http-overflow-again'))).toBeNull();
    expect(subject.add(workerDenial)).toBeNull();

    subject.advance(60_000);
    await subject.add(replayed('refs/heads/next-minute'));
    const overflow = (subject.sent.at(-1) ?? []).filter(entry => entry.overflow);
    expect(overflow.map(entry => [entry.denial.channel, entry.count])).toEqual([
      ['http', 1],
      ['worker-binding', 1],
    ]);
  });

  it('keeps a create and a revoke denial with the same reason apart', async () => {
    const subject = buffer();
    const create: DeployTokenDenial = {
      kind: 'deploy_token',
      channel: 'http',
      reason: 'not_owner',
      actor: 'ci-deploy',
      claims: {},
      operation: 'create',
    };
    const revoke: DeployTokenDenial = { ...create, operation: 'revoke' };
    await subject.add(create);
    const hop = subject.add(revoke);
    expect(hop).not.toBeNull();
    await hop;
    // `not_owner` probes carry a caller-chosen id, so each operation counts as its own
    // per-actor overflow row — still kept apart.
    expect(subject.sent.at(-1)).toEqual([
      {
        denial: {
          kind: 'deploy_token',
          channel: 'http',
          reason: 'not_owner',
          actor: 'ci-deploy',
          claims: {},
          operation: 'revoke',
        },
        count: 1,
        overflow: true,
        minute: FIRST,
      },
    ]);
  });

  it('counts create and revoke overflow rows separately', async () => {
    const subject = buffer();
    for (let index = 0; index < MAX_ISOLATE_DISTINCT_PER_MINUTE; index += 1) {
      await subject.add({ ...replayed(`refs/heads/branch-${index}`), actor: `actor-${index}` });
    }
    const denial = (operation: 'create' | 'revoke'): Denial => ({
      kind: 'deploy_token',
      channel: 'http',
      reason: 'not_owner',
      actor: 'ci-deploy',
      claims: {},
      operation,
    });
    await subject.add(denial('create'));
    await subject.add(denial('revoke'));
    // The first occurrence of each was already sent; the second is counted for the ended minute.
    expect(subject.add(denial('create'))).toBeNull();
    expect(subject.add(denial('revoke'))).toBeNull();
    subject.advance(60_000);
    await subject.add(replayed('refs/heads/next-minute'));
    const overflow = (subject.sent.at(-1) ?? []).filter(entry => entry.overflow);
    expect(
      overflow.map(entry => [
        entry.denial.kind,
        'operation' in entry.denial ? entry.denial.operation : null,
        entry.count,
      ])
    ).toEqual([
      ['deploy_token', 'create', 1],
      ['deploy_token', 'revoke', 1],
    ]);
  });

  it('builds the largest record batch the denial object accepts', () => {
    // A failed hop can hold two minutes of distinct denials, plus one overflow row per channel,
    // kind and reason. The denial object must accept that batch rather than reject the valid ones.
    const counts: DenialCount[] = Array.from(
      {
        length:
          2 * MAX_ISOLATE_DISTINCT_PER_MINUTE + MAX_ISOLATE_DISTINCT_PER_MINUTE + MAX_OVERFLOW_KEYS,
      },
      () => ({ denial: replayed('refs/heads/main'), count: 1, overflow: false, minute: FIRST })
    );
    expect(DenialCountsSchema.parse(counts)).toHaveLength(counts.length);
  });

  it('sends again on the next occurrence after a failed first send, with the lost count', async () => {
    const subject = buffer();
    subject.fail(true);
    await subject.add(replayed('refs/heads/main'));
    expect(subject.failed).toHaveLength(1);
    subject.fail(false);
    subject.advance(10_000);

    const retried = subject.add(replayed('refs/heads/main'));
    expect(retried).not.toBeNull();
    await retried;
    expect(subject.sent).toEqual([
      [{ denial: replayed('refs/heads/main'), count: 2, overflow: false, minute: FIRST }],
    ]);
    expect(subject.add(replayed('refs/heads/main'))).toBeNull();
  });

  it('keeps ended counts from a failed send for the next hop, with their own minute', async () => {
    const subject = buffer();
    await subject.add(replayed('refs/heads/main'));
    expect(subject.add(replayed('refs/heads/main'))).toBeNull();
    expect(subject.add(replayed('refs/heads/main'))).toBeNull();
    subject.advance(60_000);
    subject.fail(true);
    await subject.add(replayed('refs/heads/other'));
    subject.fail(false);
    subject.advance(10_000);

    await subject.add(replayed('refs/heads/third'));
    expect(subject.sent.at(-1)).toEqual([
      { denial: replayed('refs/heads/main'), count: 2, overflow: false, minute: FIRST },
      { denial: replayed('refs/heads/other'), count: 1, overflow: false, minute: SECOND },
      { denial: replayed('refs/heads/third'), count: 1, overflow: false, minute: SECOND },
    ]);
  });

  it('only counts during a backoff after a failed send, then sends everything once', async () => {
    const subject = buffer();
    subject.fail(true);
    await subject.add(replayed('refs/heads/a'));
    for (let index = 0; index < 20; index += 1) {
      expect(subject.add(replayed(`refs/heads/held-${index % 4}`))).toBeNull();
    }
    subject.advance(9_000);
    expect(subject.add(replayed('refs/heads/a'))).toBeNull();
    expect(subject.failed).toHaveLength(1);

    subject.advance(1_000);
    await subject.add(replayed('refs/heads/a'));
    expect(subject.failed).toHaveLength(2);
    expect(subject.failed[1].map(count => count.count).sort()).toEqual([3, 5, 5, 5, 5]);

    subject.fail(false);
    subject.advance(19_000);
    expect(subject.add(replayed('refs/heads/a'))).toBeNull();
    subject.advance(1_000);
    await subject.add(replayed('refs/heads/a'));
    expect(subject.sent).toHaveLength(1);
    expect(subject.sent[0].reduce((total, count) => total + count.count, 0)).toBe(25);

    await subject.add(replayed('refs/heads/fresh'));
    expect(subject.sent).toHaveLength(2);
  });

  it('doubles the backoff per failure up to one minute', async () => {
    const subject = buffer();
    subject.fail(true);
    const holds: number[] = [];
    await subject.add(replayed('refs/heads/start'));
    for (let failure = 0; failure < 6; failure += 1) {
      let waited = 0;
      for (;;) {
        subject.advance(1_000);
        waited += 1_000;
        const hop = subject.add(replayed('refs/heads/start'));
        if (hop !== null) {
          await hop;
          break;
        }
      }
      holds.push(waited);
    }
    expect(holds).toEqual([10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  });

  it('does not hijack named or cross-bucket denials when one overflow bucket floods', async () => {
    const subject = buffer();
    const floodCount = MAX_OVERFLOW_KEYS + 30;
    for (let index = 0; index < floodCount; index += 1) {
      await subject.add({
        ...replayed(`flood-${index}`),
        reason: 'unknown_workload',
        actor: `flood-${index}`,
      });
    }
    const named: Denial = { ...replayed('named-after-flood'), actor: 'named-actor' };
    await subject.add(named);
    expect(subject.sent.at(-1)).toEqual([
      { denial: named, count: 1, overflow: false, minute: FIRST },
    ]);

    const cross: Denial = {
      kind: 'token',
      channel: 'http',
      reason: 'unknown_scope',
      actor: 'cross-actor',
      audience: 'sts',
      scope: 'invented',
      claims: {},
    };
    await subject.add(cross);
    expect(subject.sent.at(-1)).toEqual([
      {
        denial: {
          kind: 'token',
          channel: 'http',
          reason: 'unknown_scope',
          actor: 'cross-actor',
          claims: {},
        },
        count: 1,
        overflow: true,
        minute: FIRST,
      },
    ]);

    // Per-bucket cap: 20 per-actor rows (each already sent once), then this bucket's
    // actor-less row carries the rest of the flood's unsent counts.
    subject.advance(60_000);
    await subject.add(replayed('refs/heads/next-minute'));
    const ended = (subject.sent.at(-1) ?? []).filter(
      entry => entry.denial.reason === 'unknown_workload'
    );
    expect(ended).toEqual([
      {
        denial: { channel: 'http', reason: 'unknown_workload', actor: 'overflow', claims: {} },
        count: floodCount - 21,
        overflow: true,
        minute: FIRST,
      },
    ]);
    for (const batch of subject.sent) {
      expect(DenialCountsSchema.safeParse(batch).success).toBe(true);
    }
  });

  it('collapses only the incoming bucket when every overflow bucket holds one entry', async () => {
    const subject = buffer();
    const buckets = allOverflowBuckets();
    expect(buckets).toHaveLength(MAX_OVERFLOW_KEYS);
    await fillNamedSlots(subject.add);
    for (const [index, bucketDenial] of buckets.entries()) {
      await subject.add({ ...bucketDenial, actor: `bucket-actor-${index}` });
    }
    const late: Denial = {
      channel: 'http',
      reason: 'unknown_workload',
      actor: 'late-actor',
      claims: {},
    };
    await subject.add(late);
    expect(subject.sent.at(-1)).toEqual([
      {
        denial: { channel: 'http', reason: 'unknown_workload', actor: 'overflow', claims: {} },
        count: 1,
        overflow: true,
        minute: FIRST,
      },
    ]);

    // The collapsed row was just dispatched; a second late actor in the same bucket
    // reuses that already-sent row and must batch until rollover, not dispatch again.
    const secondLate: Denial = { ...late, actor: 'second-late-actor' };
    expect(subject.add(secondLate)).toBeNull();
    subject.advance(60_000);
    await subject.add(replayed('refs/heads/next-minute'));
    expect(subject.sent.at(-1)).toContainEqual({
      denial: { channel: 'http', reason: 'unknown_workload', actor: 'overflow', claims: {} },
      count: 1,
      overflow: true,
      minute: FIRST,
    });
  });

  it('collapses the largest multi-entry bucket, preserving unsent counts in their own bucket', async () => {
    const subject = buffer();
    const buckets = allOverflowBuckets();
    expect(buckets).toHaveLength(MAX_OVERFLOW_KEYS);
    await fillNamedSlots(subject.add);
    const omitted = buckets.at(-1)!;
    const target = buckets[0];
    for (const [index, bucketDenial] of buckets.slice(0, -1).entries()) {
      await subject.add({ ...bucketDenial, actor: `bucket-actor-${index}` });
    }
    const [targetFirst, targetSecond] = [
      { ...target, actor: 'bucket-actor-0' },
      { ...target, actor: 'target-second' },
    ];
    await subject.add(targetSecond);
    // Unsent repeats on the target bucket's two per-actor rows: 2 + 3.
    expect(subject.add(targetFirst)).toBeNull();
    expect(subject.add(targetFirst)).toBeNull();
    expect(subject.add(targetSecond)).toBeNull();
    expect(subject.add(targetSecond)).toBeNull();
    expect(subject.add(targetSecond)).toBeNull();

    const late: Denial = { ...omitted, actor: 'late-omitted' };
    await subject.add(late);
    const batch = subject.sent.at(-1) ?? [];
    expect(batch).toHaveLength(2);
    expect(batch).toContainEqual({
      denial: { ...target, actor: 'overflow', claims: {} },
      count: 5,
      overflow: true,
      minute: FIRST,
    });
    expect(batch).toContainEqual({
      denial: { ...omitted, actor: 'late-omitted', claims: {} },
      count: 1,
      overflow: true,
      minute: FIRST,
    });
  });

  it('does not re-expand a bucket collapsed by the largest-bucket collapse', async () => {
    const subject = buffer();
    const buckets = allOverflowBuckets();
    expect(buckets).toHaveLength(MAX_OVERFLOW_KEYS);
    await fillNamedSlots(subject.add);
    const target = buckets[0];
    // The target bucket holds three per-actor rows, each with one unsent repeat.
    for (const actor of ['target-a', 'target-b', 'target-c']) {
      await subject.add({ ...target, actor });
      expect(subject.add({ ...target, actor })).toBeNull();
    }
    // Fill the remaining buckets except the last two, reaching MAX_OVERFLOW_KEYS
    // entries with the target bucket the only multi-entry group.
    const triggering = buckets.at(-2)!;
    for (const [index, bucketDenial] of buckets.slice(1, -2).entries()) {
      await subject.add({ ...bucketDenial, actor: `bucket-actor-${index + 1}` });
    }
    // This bucket arrives at the cap: collapsing the target bucket (3 rows into
    // its actor-less row, preserving the 3 unsent repeats) frees two slots, so
    // the cap no longer hits for the next denials.
    await subject.add({ ...triggering, actor: 'trigger-actor' });
    expect(subject.sent.at(-1)).toContainEqual({
      denial: { ...target, actor: 'overflow', claims: {} },
      count: 3,
      overflow: true,
      minute: FIRST,
    });
    expect(subject.sent.at(-1)).toContainEqual({
      denial: { ...triggering, actor: 'trigger-actor', claims: {} },
      count: 1,
      overflow: true,
      minute: FIRST,
    });
    // New actors in the already-collapsed bucket reuse its sent actor-less row
    // and batch until rollover instead of recreating per-actor rows that dispatch.
    expect(subject.add({ ...target, actor: 'target-new-1' })).toBeNull();
    expect(subject.add({ ...target, actor: 'target-new-2' })).toBeNull();
    subject.advance(60_000);
    await subject.add(replayed('refs/heads/next-minute'));
    expect(subject.sent.at(-1)).toContainEqual({
      denial: { ...target, actor: 'overflow', claims: {} },
      count: 2,
      overflow: true,
      minute: FIRST,
    });
    expect(
      subject.sent
        .flat()
        .filter(
          entry => entry.denial.actor === 'target-new-1' || entry.denial.actor === 'target-new-2'
        )
    ).toEqual([]);
  });

  it('keeps a caller named overflow separate from the collapsed row until the bucket cap', async () => {
    const subject = buffer();
    const denial = (actor: string): Denial => ({
      channel: 'http',
      reason: 'unknown_workload',
      actor,
      claims: {},
    });
    await subject.add(denial('overflow'));
    const perActorCap = MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE - 1;
    for (let index = 0; index < perActorCap; index += 1) {
      await subject.add(denial(`actor-${index}`));
    }
    // The 20 distinct actors, including the one named `overflow`, each keep a per-actor row;
    // the buffer keeps a genuine actor named `overflow` apart from the collapsed actor-less row.
    expect(subject.sent.flat().map(entry => entry.denial.actor)).toEqual([
      'overflow',
      ...Array.from({ length: perActorCap }, (_, index) => `actor-${index}`),
    ]);
    // The 21st distinct actor routes to the bucket's actor-less row.
    await subject.add(denial('actor-19'));
    expect(subject.sent.at(-1)).toEqual([
      {
        denial: { channel: 'http', reason: 'unknown_workload', actor: 'overflow', claims: {} },
        count: 1,
        overflow: true,
        minute: FIRST,
      },
    ]);
  });

  it('restores a failed actor-less row without folding it into a per-actor overflow row', async () => {
    const subject = buffer();
    const denial = (actor: string): Denial => ({
      channel: 'http',
      reason: 'unknown_workload',
      actor,
      claims: {},
    });
    await subject.add(denial('overflow'));
    for (
      let index = 0;
      index < MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE - 1;
      index += 1
    ) {
      await subject.add(denial(`actor-${index}`));
    }
    // The 21st distinct actor creates the bucket's actor-less row and its send fails.
    subject.fail(true);
    await subject.add(denial('actor-first-collapsed'));
    expect(subject.failed.at(-1)).toEqual([
      {
        denial: { channel: 'http', reason: 'unknown_workload', actor: 'overflow', claims: {} },
        count: 1,
        overflow: true,
        minute: FIRST,
      },
    ]);
    subject.fail(false);
    subject.advance(10_000);
    await subject.add(denial('actor-late'));
    expect(subject.sent.at(-1)).toEqual([
      {
        denial: { channel: 'http', reason: 'unknown_workload', actor: 'overflow', claims: {} },
        count: 2,
        overflow: true,
        minute: FIRST,
      },
    ]);
  });

  it('collapses a capped bucket under the global cap and dispatches the incoming count', async () => {
    const subject = buffer();
    const buckets = allOverflowBuckets();
    await fillNamedSlots(subject.add);
    const target = buckets[0];
    for (let index = 0; index < MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE; index += 1) {
      await subject.add({ ...target, actor: `target-actor-${index}` });
    }
    const forGlobalCap = MAX_OVERFLOW_KEYS - MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE;
    const fillers = buckets.slice(1, 1 + forGlobalCap);
    for (const [index, bucketDenial] of fillers.entries()) {
      await subject.add({ ...bucketDenial, actor: `bucket-actor-${index + 1}` });
    }
    await subject.add({ ...target, actor: 'target-actor-late' });
    // Collapsing the 20 per-actor rows leaves an actor-less row whose sent flag is reset
    // so this incoming count goes out at once.
    expect(subject.sent.at(-1)).toEqual([
      {
        denial: { ...target, actor: 'overflow', claims: {} },
        count: 1,
        overflow: true,
        minute: FIRST,
      },
    ]);
  });

  it('merges per-actor rows into an existing collapsed row at the global cap', async () => {
    const subject = buffer();
    const buckets = allOverflowBuckets();
    await fillNamedSlots(subject.add);
    const target = buckets[0];
    for (let index = 0; index < MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE; index += 1) {
      await subject.add({ ...target, actor: `target-actor-${index}` });
    }
    await subject.add({ ...target, actor: 'target-collapsed' });
    const repeated: Denial = { ...target, actor: 'target-actor-0' };
    expect(subject.add(repeated)).toBeNull();
    expect(subject.add(repeated)).toBeNull();
    const usedBuckets = MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE + 1;
    const fillers = buckets.slice(1, 1 + MAX_OVERFLOW_KEYS - usedBuckets);
    for (const [index, bucketDenial] of fillers.entries()) {
      await subject.add({ ...bucketDenial, actor: `bucket-actor-${index + 1}` });
    }
    const trigger = buckets.at(-1)!;
    await subject.add({ ...trigger, actor: 'trigger-other' });
    const batch = subject.sent.at(-1) ?? [];
    expect(batch).toHaveLength(2);
    expect(batch).toContainEqual({
      denial: { ...target, actor: 'overflow', claims: {} },
      count: 2,
      overflow: true,
      minute: FIRST,
    });
    expect(batch).toContainEqual({
      denial: { ...trigger, actor: 'trigger-other', claims: {} },
      count: 1,
      overflow: true,
      minute: FIRST,
    });
  });

  it('restores a failed collapsed batch into its pending actor-less row', async () => {
    const subject = buffer();
    const buckets = allOverflowBuckets();
    await fillNamedSlots(subject.add);
    const target = buckets[0];
    for (let index = 0; index < MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE; index += 1) {
      await subject.add({ ...target, actor: `target-actor-${index}` });
    }
    await subject.add({ ...target, actor: 'target-collapsed' });
    const repeated: Denial = { ...target, actor: 'target-actor-0' };
    expect(subject.add(repeated)).toBeNull();
    expect(subject.add(repeated)).toBeNull();
    const usedBuckets = MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE + 1;
    const fillers = buckets.slice(1, 1 + MAX_OVERFLOW_KEYS - usedBuckets);
    for (const [index, bucketDenial] of fillers.entries()) {
      await subject.add({ ...bucketDenial, actor: `bucket-actor-${index + 1}` });
    }
    const trigger = buckets.at(-1)!;
    subject.fail(true);
    await subject.add({ ...trigger, actor: 'trigger-other' });
    expect(subject.failed.at(-1)).toContainEqual({
      denial: { ...target, actor: 'overflow', claims: {} },
      count: 2,
      overflow: true,
      minute: FIRST,
    });
    subject.fail(false);
    subject.advance(10_000);
    await subject.add({ ...target, actor: 'target-late' });
    const sent = subject.sent.at(-1) ?? [];
    expect(sent).toContainEqual({
      denial: { ...target, actor: 'overflow', claims: {} },
      count: 3,
      overflow: true,
      minute: FIRST,
    });
    expect(sent).toContainEqual({
      denial: { ...trigger, actor: 'trigger-other', claims: {} },
      count: 1,
      overflow: true,
      minute: FIRST,
    });
  });

  it('counts a denial in a capped bucket when capsHit collapses that bucket', async () => {
    const subject = buffer();
    const buckets = allOverflowBuckets();
    await fillNamedSlots(subject.add);
    const target = buckets[0];
    const targetFirst: Denial = { ...target, actor: 'target-first' };
    const targetSecond: Denial = { ...target, actor: 'target-second' };
    await subject.add(targetFirst);
    await subject.add(targetSecond);
    // Unsent repeats on the target bucket's two per-actor rows: 2 + 3.
    expect(subject.add(targetFirst)).toBeNull();
    expect(subject.add(targetFirst)).toBeNull();
    expect(subject.add(targetSecond)).toBeNull();
    expect(subject.add(targetSecond)).toBeNull();
    expect(subject.add(targetSecond)).toBeNull();
    // Fill every other bucket but one: pendingOverflow reaches MAX_OVERFLOW_KEYS
    // with the target bucket holding the only multi-entry group.
    for (const [index, bucketDenial] of buckets.slice(1, -1).entries()) {
      await subject.add({ ...bucketDenial, actor: `bucket-actor-${index + 1}` });
    }
    // The incoming denial is in the target bucket; collapsing that bucket must
    // merge its 5 unsent counts plus this denial (6) rather than overwrite the
    // collapsed row.
    await subject.add({ ...target, actor: 'overflow' });
    expect(subject.sent.at(-1)).toEqual([
      {
        denial: { ...target, actor: 'overflow', claims: {} },
        count: 6,
        overflow: true,
        minute: FIRST,
      },
    ]);
    // The collapsed row now exists (and the counter did not drift), so a new
    // actor batches on it and the omitted bucket still gets its own row.
    expect(subject.add({ ...target, actor: 'target-third' })).toBeNull();
    const omitted = buckets.at(-1)!;
    await subject.add({ ...omitted, actor: 'late-omitted' });
    expect(subject.sent.at(-1)).toContainEqual({
      denial: { ...omitted, actor: 'late-omitted', claims: {} },
      count: 1,
      overflow: true,
      minute: FIRST,
    });
    subject.advance(60_000);
    await subject.add(replayed('refs/heads/next-minute'));
    expect(subject.sent.at(-1)).toContainEqual({
      denial: { ...target, actor: 'overflow', claims: {} },
      count: 1,
      overflow: true,
      minute: FIRST,
    });
  });

  it('keeps flood-refusal adds O(1) without scanning pending', async () => {
    const subject = buffer();
    const namedDenial: Denial = {
      ...replayed('named-0-0'),
      actor: 'named-actor-0',
    };
    for (let actor = 0; actor < 10; actor += 1) {
      for (let index = 0; index < 5; index += 1) {
        await subject.add({
          ...replayed(`named-${actor}-${index}`),
          actor: `named-actor-${actor}`,
        });
      }
    }
    const bucketDenial = (actor: string): Denial => ({
      channel: 'http',
      reason: 'unknown_workload',
      actor,
      claims: {},
    });
    for (let index = 0; index < MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE; index += 1) {
      await subject.add(bucketDenial(`bucket-actor-${index}`));
    }
    // The 21st actor creates the bucket's actor-less row, which is now already sent.
    await subject.add(bucketDenial('bucket-first-collapsed'));

    const mapPrototype = Map.prototype as any;
    const originalIterator = mapPrototype[Symbol.iterator];
    const originalValues = mapPrototype.values;
    const originalEntries = mapPrototype.entries;
    let steps = 0;
    const counting = (iterator: Iterator<unknown>) => ({
      next() {
        steps += 1;
        return iterator.next();
      },
      [Symbol.iterator]() {
        return this;
      },
    });
    try {
      mapPrototype[Symbol.iterator] = function (this: Map<unknown, unknown>) {
        return counting(originalIterator.call(this));
      };
      mapPrototype.values = function (this: Map<unknown, unknown>) {
        return counting(originalValues.call(this));
      };
      mapPrototype.entries = function (this: Map<unknown, unknown>) {
        return counting(originalEntries.call(this));
      };

      // A repeated named denial must not scan pending to count this actor's named rows.
      steps = 0;
      expect(subject.add(namedDenial)).toBeNull();
      expect(steps).toBe(0);

      // A distinct actor flooding an already-collapsed bucket routes directly to the
      // actor-less row without scanning pending for the bucket's per-actor rows.
      steps = 0;
      expect(subject.add(bucketDenial('bucket-late-actor'))).toBeNull();
      expect(steps).toBe(0);
    } finally {
      mapPrototype[Symbol.iterator] = originalIterator;
      mapPrototype.values = originalValues;
      mapPrototype.entries = originalEntries;
    }
  });

  it('reclaims an expired dispatch after a teardown without finally and ignores a superseded late rejection', async () => {
    let clock = Date.parse('2026-11-25T12:00:10.000Z');
    const first = deferred<void>();
    const second = deferred<void>();
    const calls: DenialCount[][] = [];
    const failed: DenialCount[][] = [];
    let sends = 0;
    const send = vi.fn((counts: DenialCount[]) => {
      calls.push(counts.map(count => ({ ...count })));
      sends += 1;
      return sends === 1 ? first.promise : second.promise;
    });
    const subject = new DenialBuffer(
      () => clock,
      (_error, counts) => failed.push(counts.map(count => ({ ...count })))
    );

    const firstHop = subject.add(send, replayed('refs/heads/main'));
    expect(firstHop).not.toBeNull();
    clock += DENIAL_DISPATCH_LEASE_MS - 1;
    expect(subject.add(send, replayed('refs/heads/main'))).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);

    clock += 1;
    const secondHop = subject.add(send, replayed('refs/heads/main'));
    expect(secondHop).not.toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
    expect(failed).toEqual([
      [{ denial: replayed('refs/heads/main'), count: 1, overflow: false, minute: FIRST }],
    ]);
    expect(calls[1]).toEqual([
      { denial: replayed('refs/heads/main'), count: 3, overflow: false, minute: FIRST },
    ]);

    // The superseded hop rejects late; it must neither clear the active hop nor restore again.
    first.reject(new Error('late superseded failure'));
    await firstHop;
    expect(subject.add(send, replayed('refs/heads/main'))).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
    expect(failed).toHaveLength(1);

    second.resolve();
    await secondHop;
    const nextSend = vi.fn(async (_counts: DenialCount[]) => {});
    const nextHop = subject.add(nextSend, replayed('refs/heads/fresh'));
    expect(nextHop).not.toBeNull();
    await nextHop;
    expect(nextSend).toHaveBeenCalledWith([
      { denial: replayed('refs/heads/fresh'), count: 1, overflow: false, minute: FIRST },
    ]);

    // The repeated main denial from while the second hop was in flight rides at rollover once,
    // proving the superseded rejection neither stranded nor double-restored its count.
    clock += 60_000;
    const rolloverSend = vi.fn(async (_counts: DenialCount[]) => {});
    const rolloverHop = subject.add(rolloverSend, replayed('refs/heads/next-minute'));
    expect(rolloverHop).not.toBeNull();
    await rolloverHop;
    expect(rolloverSend).toHaveBeenCalledWith(
      expect.arrayContaining([
        { denial: replayed('refs/heads/main'), count: 1, overflow: false, minute: FIRST },
        { denial: replayed('refs/heads/next-minute'), count: 1, overflow: false, minute: SECOND },
      ])
    );
  });

  it('backs off exponentially on consecutive stalled dispatches after one immediate recovery', async () => {
    let clock = Date.parse('2026-11-25T12:00:10.000Z');
    const failed: DenialCount[][] = [];
    const send = vi.fn((_counts: DenialCount[]) => new Promise<void>(() => {}));
    const subject = new DenialBuffer(
      () => clock,
      (_error, counts) => failed.push(counts.map(count => ({ ...count })))
    );

    expect(subject.add(send, replayed('refs/heads/main'))).not.toBeNull();
    const holds: number[] = [];
    for (let stalled = 0; stalled < 6; stalled += 1) {
      clock += DENIAL_DISPATCH_LEASE_MS;
      let waited = 0;
      for (;;) {
        const hop = subject.add(send, replayed('refs/heads/main'));
        if (hop !== null) break;
        clock += 1_000;
        waited += 1_000;
      }
      holds.push(waited);
    }
    expect(holds).toEqual([0, 10_000, 20_000, 40_000, 60_000, 60_000]);
    expect(failed).toHaveLength(6);
  });

  it('restores abandoned counts across a minute rollover', async () => {
    let clock = Date.parse('2026-11-25T12:00:10.000Z');
    const calls: DenialCount[][] = [];
    const send = vi.fn((counts: DenialCount[]) => {
      calls.push(counts.map(count => ({ ...count })));
      return calls.length === 1 ? new Promise<void>(() => {}) : Promise.resolve();
    });
    const subject = new DenialBuffer(() => clock);

    void subject.add(send, replayed('refs/heads/main'));
    clock = Date.parse('2026-11-25T12:01:05.000Z');
    await subject.add(send, replayed('refs/heads/next'));

    expect(calls[1]).toEqual(
      expect.arrayContaining([
        { denial: replayed('refs/heads/main'), count: 1, overflow: false, minute: FIRST },
        { denial: replayed('refs/heads/next'), count: 1, overflow: false, minute: SECOND },
      ])
    );
  });

  it('restores abandoned counts into a collapsed overflow row', async () => {
    let clock = Date.parse('2026-11-25T12:00:10.000Z');
    const calls: DenialCount[][] = [];
    const send = vi.fn((counts: DenialCount[]) => {
      calls.push(counts.map(count => ({ ...count })));
      return calls.length === 1 ? new Promise<void>(() => {}) : Promise.resolve();
    });
    const subject = new DenialBuffer(() => clock);
    const denial = (actor: string): Denial => ({
      ...replayed('refs/heads/main'),
      reason: 'unknown_workload',
      actor,
    });
    await fillNamedSlots(entry => subject.add(async () => {}, entry));
    const add = (entry: Denial) => subject.add(send, entry);
    const target = denial('actor-0');
    const perBucket = MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE;
    const otherBuckets = allOverflowBuckets().filter(
      bucket => overflowBucketPrefix(bucket) !== overflowBucketPrefix(target)
    );

    // The first actor is in flight; the rest of its bucket's per-actor rows plus the other
    // buckets fill the overflow budget while that dispatch stays active.
    const firstHop = add(target);
    expect(firstHop).not.toBeNull();
    for (let index = 1; index < perBucket; index += 1) {
      expect(add(denial(`actor-${index}`))).toBeNull();
    }
    for (const [index, bucket] of otherBuckets.slice(0, MAX_OVERFLOW_KEYS - perBucket).entries()) {
      expect(add({ ...bucket, actor: `bucket-actor-${index}` })).toBeNull();
    }
    // Hitting the global cap collapses the target bucket's 20 per-actor rows, including
    // the in-flight row, into the bucket's actor-less row.
    const trigger = otherBuckets.at(MAX_OVERFLOW_KEYS - perBucket)!;
    expect(add({ ...trigger, actor: 'trigger-actor' })).toBeNull();
    expect(add(denial('actor-next'))).toBeNull();

    clock += DENIAL_DISPATCH_LEASE_MS;
    await add(denial('actor-late'));

    expect(calls).toHaveLength(2);
    const collapsed = calls[1].filter(
      count =>
        count.overflow &&
        count.denial.actor === OVERFLOW_ACTOR &&
        count.denial.reason === 'unknown_workload'
    );
    expect(collapsed).toEqual([
      {
        denial: {
          channel: 'http',
          reason: 'unknown_workload',
          actor: OVERFLOW_ACTOR,
          claims: {},
        },
        count: perBucket + 2,
        overflow: true,
        minute: FIRST,
      },
    ]);
    expect(calls[1].some(count => !count.overflow)).toBe(false);
    expect(calls[1].some(count => count.denial.actor === 'actor-0')).toBe(false);
  });

  it('bounds a never-settling DenialDO record RPC and retries the restored counts after backoff', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T12:00:10.000Z'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    clearDenialBuffers();
    try {
      const calls: DenialCount[][] = [];
      const record = vi.fn(async (counts: DenialCount[]) => {
        calls.push(counts.map(count => ({ ...count })));
        return calls.length === 1 ? new Promise<never>(() => {}) : { ok: true as const };
      });
      const { env, config } = denialRecordingHarness(record);
      let hop: Promise<unknown> | undefined;
      recordDenial(
        env,
        config,
        promise => {
          hop = promise;
        },
        replayed('refs/heads/main')
      );
      expect(hop).toBeDefined();
      const settled = settlesWithin(hop!, DENIAL_OBJECT_DEADLINE_MS + 1);
      await vi.advanceTimersByTimeAsync(DENIAL_OBJECT_DEADLINE_MS + 1);
      expect(await settled).toBe(true);
      expect(record).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10_000);
      hop = undefined;
      recordDenial(
        env,
        config,
        promise => {
          hop = promise;
        },
        replayed('refs/heads/main')
      );
      expect(hop).toBeDefined();
      await hop!;
      expect(record).toHaveBeenCalledTimes(2);
      expect(calls[1]).toEqual([
        { denial: replayed('refs/heads/main'), count: 2, overflow: false, minute: FIRST },
      ]);
    } finally {
      clearDenialBuffers();
      errorLog.mockRestore();
      vi.useRealTimers();
    }
  });

  it('disposes a DenialDO record result that arrives after the RPC deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T12:00:10.000Z'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    clearDenialBuffers();
    try {
      const payload: { ok: true } = { ok: true };
      const disposeSymbol = Reflect.get(Symbol, 'dispose') as symbol | undefined;
      let disposed = 0;
      if (disposeSymbol !== undefined) {
        Object.defineProperty(payload, disposeSymbol, {
          value: () => {
            disposed += 1;
          },
        });
      }
      const delayed = deferred<{ ok: true }>();
      const { env, config } = denialRecordingHarness(() => delayed.promise);
      let hop: Promise<unknown> | undefined;
      recordDenial(
        env,
        config,
        promise => {
          hop = promise;
        },
        replayed('refs/heads/main')
      );
      const settled = settlesWithin(hop!, DENIAL_OBJECT_DEADLINE_MS + 1);
      await vi.advanceTimersByTimeAsync(DENIAL_OBJECT_DEADLINE_MS + 1);
      expect(await settled).toBe(true);
      delayed.resolve(payload);
      await delayed.promise;
      await Promise.resolve();
      await Promise.resolve();
      expect(disposed).toBe(disposeSymbol === undefined ? 0 : 1);
    } finally {
      clearDenialBuffers();
      errorLog.mockRestore();
      vi.useRealTimers();
    }
  });

  it('saturates accumulated denial counts at 1,000,000 instead of poisoning the buffer', async () => {
    const subject = buffer();
    subject.fail(true);
    const flood = replayed('refs/heads/flood');
    await subject.add(flood);
    for (let i = 0; i < 1_000_005; i += 1) {
      void subject.add(flood);
    }
    subject.fail(false);
    subject.advance(10_000);
    await subject.add(flood);
    expect(subject.sent.length).toBeGreaterThanOrEqual(1);
    for (const batch of subject.sent) {
      expect(DenialCountsSchema.safeParse(batch).success).toBe(true);
      for (const entry of batch) {
        expect(entry.count).toBeLessThanOrEqual(1_000_000);
      }
    }
  });
});
