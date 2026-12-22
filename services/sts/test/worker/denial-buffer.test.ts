import { BUNDLE_DENIED_REASONS } from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DB_MIGRATION_LEASE_DENIAL_REASONS,
  DEPLOY_TOKEN_DENIAL_REASONS,
  DenialBuffer,
  DenialCountsSchema,
  GITHUB_APP_TOKEN_DENIAL_REASONS,
  MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE,
  MAX_ISOLATE_DISTINCT_PER_MINUTE,
  MAX_OVERFLOW_KEYS,
  OVERFLOW_ACTOR,
  OVERFLOW_KEY_GLOB,
  OVERFLOW_KEY_PREFIX,
  TOKEN_DENIED_REASONS,
  clearDenialBuffers,
  collapsedOverflowDenial,
  isOverflowKey,
  overflowBucketPrefix,
  overflowBucketRange,
  overflowKey,
  recordDenial,
  type Denial,
  type DenialCount,
  type DeployTokenDenial,
} from '../../src/audit/denials';
import { DENIAL_DISPATCH_TIMEOUT_MS, DENIAL_OBJECT_DEADLINE_MS } from '../../src/constants';
import type { DenialDO } from '../../src/dos/DenialDO';
import { config, env } from './test-env';

beforeEach(() => {
  clearDenialBuffers();
});

afterEach(() => {
  clearDenialBuffers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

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
const BACKOFF_BASE_MS = 10_000;
const BACKOFF_CAP_MS = 60_000;
const MINUTE_MS = 60_000;

/** Installs a stand-in DenialDO whose `record` is `handler`, bypassing the real object. */
function standInDenialObject(handler: DenialDO['record']): void {
  const namespace = env.STS_DENIAL_DO;
  const getByName = namespace.getByName.bind(namespace);
  vi.spyOn(namespace, 'getByName').mockImplementation(name => {
    const real = getByName(name);
    return {
      id: real.id,
      record: (...args: Parameters<DenialDO['record']>) => handler(...args),
    } as unknown as DurableObjectStub<DenialDO>;
  });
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

describe('isolate denial buffer dispatch lease faults', () => {
  it('abandons a hung dispatch after its lease and preserves counts across a minute rollover', async () => {
    let clock = Date.parse('2026-11-25T12:00:10.000Z');
    const failures: DenialCount[][] = [];
    const instance = new DenialBuffer(
      () => clock,
      (_error, counts) => failures.push(counts.map(count => ({ ...count })))
    );
    const hung = Promise.withResolvers<void>();
    const first = instance.add(() => hung.promise, replayed('refs/heads/main'));
    expect(first).not.toBeNull();
    // While the lease is still valid, a concurrent add only counts.
    expect(
      instance.add(async () => {
        throw new Error('must not race the active dispatch');
      }, replayed('refs/heads/second'))
    ).toBeNull();

    // A cancelled waitUntil leaves the lease active; a later add past expiry and across a minute
    // boundary abandons it, restores its count for its own minute, and sends once backoff clears.
    clock += MINUTE_MS;
    let batch: DenialCount[] | undefined;
    const hop = instance.add(async counts => {
      batch = counts;
    }, replayed('refs/heads/after'));
    expect(hop).not.toBeNull();
    await hop;
    expect(failures).toEqual([
      [{ denial: replayed('refs/heads/main'), count: 1, overflow: false, minute: FIRST }],
    ]);
    expect(batch).toEqual([
      { denial: replayed('refs/heads/main'), count: 1, overflow: false, minute: FIRST },
      { denial: replayed('refs/heads/second'), count: 1, overflow: false, minute: FIRST },
      { denial: replayed('refs/heads/after'), count: 1, overflow: false, minute: SECOND },
    ]);

    hung.resolve();
    await first;
  });

  it('applies exponential backoff anchored at lease expiry across repeated hung dispatches', async () => {
    let clock = Date.parse('2026-11-25T12:00:10.000Z');
    const failures: DenialCount[][] = [];
    const instance = new DenialBuffer(
      () => clock,
      (_error, counts) => failures.push(counts.map(count => ({ ...count })))
    );
    const hung = () => new Promise<void>(() => {});
    expect(instance.add(hung, replayed('refs/heads/main'))).not.toBeNull();

    const holds: number[] = [];
    let dispatchStartedAt = clock;
    for (let failure = 1; failure <= 6; failure += 1) {
      clock = dispatchStartedAt + DENIAL_DISPATCH_TIMEOUT_MS;
      expect(instance.add(hung, replayed('refs/heads/main'))).toBeNull();
      expect(failures).toHaveLength(failure);

      const expectedHold = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (failure - 1));
      holds.push(expectedHold);
      clock += expectedHold - 1;
      expect(instance.add(hung, replayed('refs/heads/main'))).toBeNull();
      expect(failures).toHaveLength(failure);
      clock += 1;
      expect(instance.add(hung, replayed('refs/heads/main'))).not.toBeNull();
      dispatchStartedAt = clock;
    }
    expect(holds).toEqual([10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
    expect(DENIAL_DISPATCH_TIMEOUT_MS).toBeGreaterThan(DENIAL_OBJECT_DEADLINE_MS);
  });

  it('reuses one batch id across deadline retries and starts a new one after success', async () => {
    let clock = Date.parse('2026-11-25T12:00:10.000Z');
    const instance = new DenialBuffer(() => clock);
    const sent: Array<{ id: string; counts: DenialCount[] }> = [];
    const hung = Promise.withResolvers<void>();
    const first = instance.add(async (counts, id) => {
      sent.push({ id, counts });
      await hung.promise;
    }, replayed('refs/heads/main'));
    expect(first).not.toBeNull();
    // A repeat while the first hop hangs is only counted, then restored under the same batch id.
    expect(
      instance.add(async () => {
        throw new Error('must not race the active dispatch');
      }, replayed('refs/heads/main'))
    ).toBeNull();
    clock += DENIAL_DISPATCH_TIMEOUT_MS + BACKOFF_BASE_MS;
    const retry = instance.add(async (counts, id) => {
      sent.push({ id, counts });
    }, replayed('refs/heads/main'));
    expect(retry).not.toBeNull();
    await retry;
    expect(sent).toHaveLength(2);
    expect(sent[1]?.id).toBe(sent[0]?.id);
    expect(sent[1]?.counts).toEqual([
      { denial: replayed('refs/heads/main'), count: 3, overflow: false, minute: FIRST },
    ]);

    await instance.add(async (counts, id) => {
      sent.push({ id, counts });
    }, replayed('refs/heads/other'));
    expect(sent).toHaveLength(3);
    expect(sent[2]?.id).not.toBe(sent[0]?.id);

    hung.resolve();
    await first;
  });

  it('ignores a late-resolving abandoned dispatch without clearing a newer lease', async () => {
    let clock = Date.parse('2026-11-25T12:00:10.000Z');
    const failures: DenialCount[][] = [];
    const instance = new DenialBuffer(
      () => clock,
      (_error, counts) => failures.push(counts.map(count => ({ ...count })))
    );
    const first = Promise.withResolvers<void>();
    const firstHop = instance.add(() => first.promise, replayed('refs/heads/first'));
    expect(firstHop).not.toBeNull();
    clock += DENIAL_DISPATCH_TIMEOUT_MS;
    expect(
      instance.add(() => new Promise<void>(() => {}), replayed('refs/heads/second'))
    ).toBeNull();
    expect(failures).toHaveLength(1);

    clock += BACKOFF_BASE_MS;
    const second = Promise.withResolvers<void>();
    const secondHop = instance.add(() => second.promise, replayed('refs/heads/third'));
    expect(secondHop).not.toBeNull();

    first.resolve();
    await firstHop;
    // The abandoned send's finally must not clear the newer dispatch lease.
    expect(
      instance.add(async () => {
        throw new Error('must not race the newer dispatch');
      }, replayed('refs/heads/fourth'))
    ).toBeNull();

    second.resolve();
    await secondHop;
    let batch: DenialCount[] | undefined;
    await instance.add(async counts => {
      batch = counts;
    }, replayed('refs/heads/fifth'));
    expect(batch).toEqual([
      { denial: replayed('refs/heads/fourth'), count: 1, overflow: false, minute: FIRST },
      { denial: replayed('refs/heads/fifth'), count: 1, overflow: false, minute: FIRST },
    ]);
  });

  it('ignores a late-rejecting abandoned dispatch without double-restoring counts or failures', async () => {
    let clock = Date.parse('2026-11-25T12:00:10.000Z');
    const failures: DenialCount[][] = [];
    const instance = new DenialBuffer(
      () => clock,
      (_error, counts) => failures.push(counts.map(count => ({ ...count })))
    );
    const first = Promise.withResolvers<void>();
    const firstHop = instance.add(() => first.promise, replayed('refs/heads/first'));
    expect(firstHop).not.toBeNull();
    clock += DENIAL_DISPATCH_TIMEOUT_MS;
    expect(
      instance.add(() => new Promise<void>(() => {}), replayed('refs/heads/second'))
    ).toBeNull();
    expect(failures).toHaveLength(1);

    clock += BACKOFF_BASE_MS;
    const second = Promise.withResolvers<void>();
    const secondHop = instance.add(() => second.promise, replayed('refs/heads/third'));
    expect(secondHop).not.toBeNull();

    first.reject(new Error('abandoned send failed late'));
    await firstHop;
    expect(failures).toHaveLength(1);
    expect(
      instance.add(async () => {
        throw new Error('must not race the newer dispatch');
      }, replayed('refs/heads/fourth'))
    ).toBeNull();

    second.resolve();
    await secondHop;
    let batch: DenialCount[] | undefined;
    await instance.add(async counts => {
      batch = counts;
    }, replayed('refs/heads/fifth'));
    expect(batch).toEqual([
      { denial: replayed('refs/heads/fourth'), count: 1, overflow: false, minute: FIRST },
      { denial: replayed('refs/heads/fifth'), count: 1, overflow: false, minute: FIRST },
    ]);
  });

  it('forwards one batch id through a recordDenial deadline retry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T12:00:10.000Z'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const batchIds: Array<string | undefined> = [];
    const pending = Promise.withResolvers<Awaited<ReturnType<DenialDO['record']>>>();
    standInDenialObject(async (_counts, _capability, batchId) => {
      batchIds.push(batchId);
      if (batchIds.length === 1) return await pending.promise;
      return { ok: true } as const;
    });

    const first: Promise<unknown>[] = [];
    recordDenial(env, config, promise => first.push(promise), replayed('refs/heads/main'));
    await vi.advanceTimersByTimeAsync(DENIAL_OBJECT_DEADLINE_MS);
    await first[0];
    expect(batchIds).toHaveLength(1);
    expect(typeof batchIds[0]).toBe('string');

    vi.advanceTimersByTime(BACKOFF_BASE_MS);
    const retried: Promise<unknown>[] = [];
    recordDenial(env, config, promise => retried.push(promise), replayed('refs/heads/other'));
    expect(retried).toHaveLength(1);
    await retried[0];
    expect(batchIds).toHaveLength(2);
    expect(batchIds[1]).toBe(batchIds[0]);

    pending.resolve({ ok: true });
    await Promise.resolve();
  });

  it('bounds recordDenial to a hung DenialDO stub, disposes results, and recovers after backoff', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T12:00:10.000Z'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending = Promise.withResolvers<Awaited<ReturnType<DenialDO['record']>>>();
    let handler: DenialDO['record'] = async () => pending.promise;
    standInDenialObject((...args) => handler(...args));

    const waitUntil: Promise<unknown>[] = [];
    recordDenial(env, config, promise => waitUntil.push(promise), replayed('refs/heads/main'));
    expect(waitUntil).toHaveLength(1);
    let settled = false;
    void waitUntil[0].then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(DENIAL_OBJECT_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await waitUntil[0];
    expect(errorLog).toHaveBeenCalled();

    // During backoff the repeated denial only counts; no second hop is started.
    const duringBackoff: Promise<unknown>[] = [];
    recordDenial(env, config, promise => duringBackoff.push(promise), replayed('refs/heads/main'));
    expect(duringBackoff).toHaveLength(0);

    // A result that lands after the deadline is disposed while the context lives.
    const lateDispose = vi.fn();
    const late = { ok: true as const };
    Object.defineProperty(late, Symbol.dispose, { value: lateDispose, enumerable: false });
    pending.resolve(late);
    for (let turn = 0; turn < 8 && lateDispose.mock.calls.length === 0; turn += 1) {
      await Promise.resolve();
    }
    expect(lateDispose).toHaveBeenCalledTimes(1);

    // Once backoff clears, the restored and new counts go out and the answered result is disposed.
    vi.advanceTimersByTime(BACKOFF_BASE_MS);
    let sent: DenialCount[] | undefined;
    const answeredDispose = vi.fn();
    handler = async counts => {
      sent = counts;
      const result = { ok: true as const };
      Object.defineProperty(result, Symbol.dispose, { value: answeredDispose, enumerable: false });
      return result;
    };
    const recovered: Promise<unknown>[] = [];
    recordDenial(env, config, promise => recovered.push(promise), replayed('refs/heads/main'));
    expect(recovered).toHaveLength(1);
    await recovered[0];
    expect(answeredDispose).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([
      { denial: replayed('refs/heads/main'), count: 3, overflow: false, minute: FIRST },
    ]);
  });
});
