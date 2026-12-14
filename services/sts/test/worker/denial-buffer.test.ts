import { describe, expect, it } from 'vitest';
import {
  DenialBuffer,
  DenialCountsSchema,
  MAX_ISOLATE_DISTINCT_PER_MINUTE,
  MAX_OVERFLOW_KEYS,
  type Denial,
  type DenialCount,
  type DeployTokenDenial,
} from '../../src/audit/denials';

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
