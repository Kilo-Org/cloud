import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  DEFAULT_BILLING_HEARTBEAT_SECONDS,
  DEFAULT_STALE_INTERVAL_GRACE_SECONDS,
} from '@kilocode/container-usage';
import {
  checkContainerCapacity,
  FUNDED_CONTAINER_MINIMUM_MICRODOLLARS,
  LOW_BALANCE_CONTAINER_LIMIT,
  ORGANIZATION_CONTAINER_LIMIT,
  USER_CONTAINER_LIMIT,
} from './capacity';

type Tx = Parameters<typeof checkContainerCapacity>[0];
type CapacityRequest = Parameters<typeof checkContainerCapacity>[1];
type Execute = (query: SQL) => Promise<{ rows: Record<string, unknown>[] }>;

const dialect = new PgDialect();

function request(overrides: {
  actor?: CapacityRequest['actor'];
  subject?: CapacityRequest['subject'];
  instanceId?: string;
  metadata?: Record<string, string>;
}): CapacityRequest {
  return {
    instanceId: overrides.instanceId ?? 'instance-1',
    actor: overrides.actor ?? { type: 'user', id: 'user-1' },
    subject: overrides.subject ?? { type: 'user', id: 'user-1' },
    metadata: overrides.metadata,
  };
}

function createTx(stateRow: Record<string, unknown> = {}) {
  const execute = vi.fn<Execute>(async query => {
    const { sql } = dialect.sqlToQuery(query);
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    return { rows: [stateRow] };
  });
  return { tx: { execute } as unknown as Tx, execute };
}

function compiled(execute: ReturnType<typeof vi.fn<Execute>>, index: number) {
  return dialect.sqlToQuery(execute.mock.calls[index]![0]);
}

describe('checkContainerCapacity', () => {
  it.each([
    ['code-review origin', request({ metadata: { origin: 'code-review' } })],
    ['crv instance', request({ instanceId: 'crv-123' })],
  ])('bypasses all database queries for %s', async (_, input) => {
    const { tx, execute } = createTx();
    await expect(checkContainerCapacity(tx, input)).resolves.toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });

  it('acquires all sorted scope locks in one ordered statement then reads state in one statement', async () => {
    const { tx, execute } = createTx({
      balance: 10_000_000n,
      live_0: 0,
      live_1: 0,
    });
    const input = request({
      actor: { type: 'user', id: 'user-1' },
      subject: { type: 'org', id: 'org-1' },
    });

    await checkContainerCapacity(tx, input);

    expect(execute).toHaveBeenCalledTimes(2);
    const lock = compiled(execute, 0);
    expect(lock.sql).toMatch(/WITH ordered_keys AS MATERIALIZED/i);
    expect(lock.sql).toMatch(/WITH ORDINALITY/i);
    expect(lock.sql).toMatch(/ORDER BY ord/i);
    expect(lock.sql).toMatch(/pg_advisory_xact_lock\(hashtextextended\(lock_key, 0\)\)/i);
    expect(lock.sql.match(/pg_advisory_xact_lock/g)).toHaveLength(1);
    expect(lock.params).toEqual([
      ['container-capacity:org:org-1', 'container-capacity:user:user-1'],
    ]);

    const state = compiled(execute, 1);
    expect(state.sql).toContain('total_microdollars_acquired');
    expect(state.sql.match(/SELECT count\(\*\)/g)).toHaveLength(2);
    expect(state.sql).toContain('actor_type');
    expect(state.sql).toContain('subject_type');
    expect(state.sql).toMatch(/\bor\b/i);
    expect(state.sql).toContain('coalesce(');
    expect(state.sql).toContain("->>'origin'");
    expect(state.sql).toMatch(/<> \$\d+/);
    expect(state.sql).not.toContain("<> 'code-review'");
    const expectedLiveWindowSeconds = Math.min(
      2 * DEFAULT_BILLING_HEARTBEAT_SECONDS + 60,
      DEFAULT_STALE_INTERVAL_GRACE_SECONDS
    );
    expect(state.sql).toContain('now() - make_interval(secs => $');
    expect(state.params.filter(value => value === expectedLiveWindowSeconds)).toHaveLength(2);
    expect(state.sql).not.toContain("interval '11 minutes'");
    expect(state.sql).toMatch(/instance_id.*<>/);
    expect(state.params).toEqual(
      expect.arrayContaining([
        'org-1',
        'user-1',
        'user-1',
        'org-1',
        'open',
        'cloud-agent-next-%',
        '%code-review%',
        'crv-%',
        'code-review',
        'code-review',
        'instance-1',
        'instance-1',
        'instance-1',
      ])
    );
    // The lock statement must fully finish before the post-lock read starts.
    expect(execute.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[1]!);
  });

  it('applies the balance-aware personal limit to personal bots and shares the user scope', async () => {
    const personalBot = request({
      actor: { type: 'bot', id: 'bot-1' },
      subject: { type: 'user', id: 'user-1' },
    });

    const unfunded = createTx({ balance: 0, live_0: LOW_BALANCE_CONTAINER_LIMIT });
    await expect(checkContainerCapacity(unfunded.tx, personalBot)).resolves.toEqual({
      kind: 'rejected',
      code: 'container_limit_reached',
      message: `container_limit_reached: The user has reached its limit of ${LOW_BALANCE_CONTAINER_LIMIT} concurrent containers. Stop an existing container before starting another.`,
    });
    const unfundedState = compiled(unfunded.execute, 1);
    expect(unfundedState.sql).toContain('total_microdollars_acquired');
    expect(unfundedState.sql).toContain('kilocode_users');
    expect(unfundedState.sql).toMatch(/\bor\b/i);
    expect(unfundedState.sql).toContain('actor_type');
    expect(unfundedState.sql).toContain('subject_type');

    const funded = createTx({
      balance: FUNDED_CONTAINER_MINIMUM_MICRODOLLARS,
      live_0: USER_CONTAINER_LIMIT,
    });
    await expect(checkContainerCapacity(funded.tx, personalBot)).resolves.toEqual({
      kind: 'rejected',
      code: 'container_limit_reached',
      message: `container_limit_reached: The user has reached its limit of ${USER_CONTAINER_LIMIT} concurrent containers. Stop an existing container before starting another.`,
    });
  });

  it('omits the balance lookup and user cap for organization bots', async () => {
    const { tx, execute } = createTx({
      live_0: ORGANIZATION_CONTAINER_LIMIT,
    });
    await expect(
      checkContainerCapacity(
        tx,
        request({
          actor: { type: 'bot', id: 'user-1' },
          subject: { type: 'org', id: 'org-1' },
        })
      )
    ).resolves.toEqual({
      kind: 'rejected',
      code: 'container_limit_reached',
      message: `container_limit_reached: The organization has reached its limit of ${ORGANIZATION_CONTAINER_LIMIT} concurrent containers. Stop an existing container before starting another.`,
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(compiled(execute, 0).params).toEqual([['container-capacity:org:org-1']]);
    const state = compiled(execute, 1);
    expect(state.sql).not.toContain('total_microdollars_acquired');
    expect(state.sql).not.toContain('kilocode_users');
    expect(state.sql).not.toContain('organizations');
    expect(state.sql.match(/SELECT count\(\*\)/g)).toHaveLength(1);
  });

  it.each([
    ['below threshold', FUNDED_CONTAINER_MINIMUM_MICRODOLLARS - 1, LOW_BALANCE_CONTAINER_LIMIT],
    ['at threshold', FUNDED_CONTAINER_MINIMUM_MICRODOLLARS, USER_CONTAINER_LIMIT],
  ])('applies the %s personal limit', async (_, balance, limit) => {
    const rejected = createTx({ balance, live_0: limit });
    const rejection = await checkContainerCapacity(rejected.tx, request({}));
    expect(rejection).toEqual({
      kind: 'rejected',
      code: 'container_limit_reached',
      message: `container_limit_reached: The user has reached its limit of ${limit} concurrent containers. Stop an existing container before starting another.`,
    });

    const admitted = createTx({ balance, live_0: limit - 1 });
    await expect(checkContainerCapacity(admitted.tx, request({}))).resolves.toBeUndefined();
  });

  it('rejects at the organization limit and logs the warning payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { tx, execute } = createTx({
      balance: 0,
      live_0: 0,
      live_1: ORGANIZATION_CONTAINER_LIMIT,
    });
    const input = request({
      actor: { type: 'user', id: 'user-1' },
      subject: { type: 'org', id: 'org-1' },
    });

    await expect(checkContainerCapacity(tx, input)).resolves.toEqual({
      kind: 'rejected',
      code: 'container_limit_reached',
      message: `container_limit_reached: The organization has reached its limit of ${ORGANIZATION_CONTAINER_LIMIT} concurrent containers. Stop an existing container before starting another.`,
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
      message: 'Container concurrency limit reached',
      event: 'container_limit_reached',
      subjectType: 'org',
      subjectId: 'org-1',
      instanceId: 'instance-1',
      live: ORGANIZATION_CONTAINER_LIMIT,
      limit: ORGANIZATION_CONTAINER_LIMIT,
    });
    warn.mockRestore();
  });

  it('checks the user scope before the organization scope', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { tx } = createTx({
      balance: FUNDED_CONTAINER_MINIMUM_MICRODOLLARS,
      live_0: USER_CONTAINER_LIMIT,
      live_1: 0,
    });

    await expect(
      checkContainerCapacity(
        tx,
        request({
          actor: { type: 'user', id: 'user-1' },
          subject: { type: 'org', id: 'org-1' },
        })
      )
    ).resolves.toEqual({
      kind: 'rejected',
      code: 'container_limit_reached',
      message: `container_limit_reached: The user has reached its limit of ${USER_CONTAINER_LIMIT} concurrent containers. Stop an existing container before starting another.`,
    });
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toMatchObject({
      subjectType: 'user',
      subjectId: 'user-1',
      live: USER_CONTAINER_LIMIT,
      limit: USER_CONTAINER_LIMIT,
    });
    warn.mockRestore();
  });
});
