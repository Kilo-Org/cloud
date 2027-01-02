import { CLOUDFLARE_DEPLOY_MAX_TTL_SECONDS } from '@kilocode/sts-contracts';
import { runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { STALE_ALARM_GRACE_MS } from '../../src/audit/log';
import {
  DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
  DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING,
  DEPLOY_TOKEN_DELETE_RETRY_MS,
  DEPLOY_TOKEN_DELETES_PER_ALARM,
  DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS,
  DEPLOY_TOKEN_MINT_BUDGET_MS,
  DEPLOY_TOKEN_SWEEP_INTERVAL_MS,
  DEPLOY_TOKEN_SWEEP_PAGE_SIZE,
} from '../../src/constants';
import { DeployTokenDO, type DeployTokenMintRequest } from '../../src/dos/DeployTokenDO';
import { getDeployTokenStub } from '../../src/dos/stubs';
import {
  CALLER,
  alarmNow,
  bouncerGrant,
  cloudflareIso,
  github,
  installFakes,
  sqlInObject,
  sweepState,
  type FakeCloudflare,
} from './helpers/deploy-token';
import { config, env } from './test-env';

function stub() {
  return getDeployTokenStub(env, config);
}

function mintRequest(): DeployTokenMintRequest {
  return {
    environment: config.environment,
    caller: { ...CALLER },
    grant: bouncerGrant(),
    requestedAt: Date.now(),
  };
}

function tokenIdFor(index: number): string {
  return index.toString(16).padStart(32, '0');
}

async function coldStartAlarm(): Promise<number | null> {
  await runInDurableObject(stub(), (_instance, state) => state.abort('test restart')).catch(
    () => undefined
  );
  return await runInDurableObject(stub(), (_instance, state) => state.storage.getAlarm());
}

async function currentAlarm(): Promise<number | null> {
  return await runInDurableObject(stub(), (_instance, state) => state.storage.getAlarm());
}

function callerJson(workload: string): string {
  return JSON.stringify({ ...CALLER, workload });
}

/** A mint whose budget nearly ran out, so an unknown 502 does not wait to retry. */
function nearDeadlineMintRequest(): DeployTokenMintRequest {
  return {
    ...mintRequest(),
    requestedAt: Date.now() - DEPLOY_TOKEN_MINT_BUDGET_MS + 5_000,
  };
}

async function seedSweep(nextSweepAt: number, pendingSweepAt: number | null = null): Promise<void> {
  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.sql.exec(
      'INSERT INTO deploy_token_sweep (id, next_sweep_at, page, pending_sweep_at) VALUES (1, ?, NULL, ?)',
      nextSweepAt,
      pendingSweepAt
    );
  });
}

function listCalls(cloudflare: FakeCloudflare) {
  return cloudflare.calls.filter(call => call.method === 'GET' && call.path.includes('/tokens?'));
}

async function waitForListCalls(cloudflare: FakeCloudflare, count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(listCalls(cloudflare).length).toBeGreaterThanOrEqual(count);
  });
}

async function seedExpiredActiveTokens(
  cloudflare: FakeCloudflare,
  count: number,
  now: number
): Promise<void> {
  const expiresAt = now - 60_000;
  const createdAt = now - 3_600_000;
  for (let index = 0; index < count; index += 1) {
    cloudflare.tokens.set(tokenIdFor(index), {
      name: `sts-${config.environment}-ci-deploy-other-1-${index}`,
      expiresOn: cloudflareIso(expiresAt),
    });
  }
  await runInDurableObject(stub(), (_instance, state) => {
    for (let index = 0; index < count; index += 1) {
      state.storage.sql.exec(
        `INSERT INTO deploy_token (token_id, workload, caller, run_id, permission_set, state, created_at, expires_at, intended_scripts, intended_routes, zones, window_check) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        tokenIdFor(index),
        'ci-deploy-other',
        callerJson('ci-deploy-other'),
        '1',
        'bouncer-deploy',
        'active',
        createdAt,
        expiresAt,
        '[]',
        '[]',
        '[]',
        'checked'
      );
    }
  });
}

it('reconstructs the expiry alarm on cold start at account_limit and unblocks minting after reaping', async () => {
  const start = 1_800_100_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await seedExpiredActiveTokens(cloudflare, DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING, start);

  expect(await coldStartAlarm()).toBe(start + 1_000);

  const limited = await stub().mint(mintRequest());
  expect(limited).toEqual({
    status: 'limited',
    reason: 'account_limit',
    retryAfterSeconds: DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
  });
  expect(cloudflare.creates()).toEqual([]);

  await alarmNow();
  const afterAlarm = await runInDurableObject(stub(), async (_instance, state) => ({
    deleted: state.storage.sql
      .exec<{ count: number }>("SELECT count(*) AS count FROM deploy_token WHERE state = 'deleted'")
      .one().count,
    owed: state.storage.sql
      .exec<{ count: number }>(
        "SELECT count(*) AS count FROM deploy_token WHERE state = 'active' AND delete_cause = 'expired'"
      )
      .one().count,
    alarm: await state.storage.getAlarm(),
  }));
  expect(afterAlarm.deleted).toBe(DEPLOY_TOKEN_DELETES_PER_ALARM);
  expect(afterAlarm.owed).toBe(
    DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING - DEPLOY_TOKEN_DELETES_PER_ALARM
  );
  expect(cloudflare.tokens.size).toBe(
    DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING - DEPLOY_TOKEN_DELETES_PER_ALARM
  );
  expect(afterAlarm.alarm).toBe(start + DEPLOY_TOKEN_DELETE_RETRY_MS);

  expect((await stub().mint(mintRequest())).status).toBe('minted');
});

it('replaces a stale past alarm with the pending expiry work on cold start', async () => {
  const start = 1_800_110_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  await seedExpiredActiveTokens(cloudflare, 1, start);
  const stale = start - STALE_ALARM_GRACE_MS - 60_000;
  await runInDurableObject(stub(), async (_instance, state) => {
    await state.storage.setAlarm(stale);
  });
  expect(await coldStartAlarm()).toBe(start + 1_000);
});

it('leaves an empty cold-started object unarmed', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_120_000_000);
  expect(await coldStartAlarm()).toBeNull();
});

it('cold-starts with an alarm for owed deletions and honours a persisted credential hold', async () => {
  const start = 1_800_130_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  installFakes(github);
  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO deploy_token (token_id, workload, caller, run_id, permission_set, state, created_at, expires_at, delete_cause, delete_retry_at, intended_scripts, intended_routes, zones) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      tokenIdFor(1),
      'ci-deploy-other',
      callerJson('ci-deploy-other'),
      '1',
      'bouncer-deploy',
      'failed',
      start - 7_200_000,
      start - 3_600_000,
      'expired',
      null,
      '[]',
      '[]',
      '[]'
    );
  });
  expect(await coldStartAlarm()).toBe(start + 1_000);

  await runInDurableObject(stub(), async (_instance, state) => {
    state.storage.sql.exec(
      'INSERT INTO deploy_token_credential_hold (id, until, hold_ms) VALUES (1, ?, ?)',
      start + 120_000,
      60_000
    );
    await state.storage.deleteAlarm();
  });
  expect(await coldStartAlarm()).toBe(start + 120_000);
});

it('cold-starts with an alarm for an interrupted pending creation', async () => {
  const start = 1_800_140_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  installFakes(github);
  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO deploy_token (token_id, workload, caller, run_id, permission_set, state, created_at, expires_at, intended_scripts, intended_routes, zones) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      null,
      'ci-deploy-other',
      callerJson('ci-deploy-other'),
      '1',
      'bouncer-deploy',
      'pending',
      start - 1_000,
      start + 7_000,
      '[]',
      '[]',
      '[]'
    );
  });
  expect(await coldStartAlarm()).toBe(start + 7_000);
});

it('reconstructs a missing alarm on a warm limit refusal', async () => {
  const start = 1_800_150_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await seedExpiredActiveTokens(cloudflare, DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING, start);
  await runInDurableObject(stub(), async (_instance, state) => {
    await state.storage.deleteAlarm();
  });

  const limited = await stub().mint(mintRequest());
  expect(limited).toMatchObject({ status: 'limited', reason: 'account_limit' });
  expect(cloudflare.creates()).toEqual([]);
  expect(await currentAlarm()).toBe(start + 1_000);
});

it('keeps the owed-deletion retry throttle when a warm limit refusal reconstructs the alarm after 502 deletes', async () => {
  const start = 1_800_160_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  cloudflare.setDeleteStatus(502);
  await seedExpiredActiveTokens(cloudflare, DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING, start);

  await alarmNow();
  expect(cloudflare.deletes()).toHaveLength(DEPLOY_TOKEN_DELETES_PER_ALARM);
  expect(await currentAlarm()).toBe(start + DEPLOY_TOKEN_DELETE_RETRY_MS);

  await runInDurableObject(stub(), async (_instance, state) => {
    await state.storage.deleteAlarm();
  });
  const limited = await stub().mint(mintRequest());
  expect(limited).toMatchObject({ status: 'limited', reason: 'account_limit' });
  expect(cloudflare.creates()).toEqual([]);
  expect(cloudflare.deletes()).toHaveLength(DEPLOY_TOKEN_DELETES_PER_ALARM);
  expect(await currentAlarm()).toBe(start + DEPLOY_TOKEN_DELETE_RETRY_MS);
});

it('recovers alarm scheduling on the next mint after a transient cold-start getAlarm failure', async () => {
  const start = 1_800_165_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await seedExpiredActiveTokens(cloudflare, DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING, start);

  const observed = await runInDurableObject(stub(), async (_instance, state) => {
    let initialization = Promise.resolve();
    const block = vi.spyOn(state, 'blockConcurrencyWhile').mockImplementation(((
      callback: () => void | Promise<void>
    ) => {
      initialization = Promise.resolve(callback());
      return initialization;
    }) as typeof state.blockConcurrencyWhile);
    const getAlarm = vi
      .spyOn(state.storage, 'getAlarm')
      .mockRejectedValue(new Error('seeded getAlarm failure'));
    try {
      const instance = new DeployTokenDO(state, env);
      await initialization;
      getAlarm.mockRestore();
      const afterFailedStart = await state.storage.getAlarm();
      const limited = await instance.mint(mintRequest());
      const recovered = await state.storage.getAlarm();
      return { afterFailedStart, limited, recovered };
    } finally {
      block.mockRestore();
      getAlarm.mockRestore();
    }
  });

  expect(observed.afterFailedStart).toBeNull();
  expect(observed.limited).toEqual({
    status: 'limited',
    reason: 'account_limit',
    retryAfterSeconds: DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
  });
  expect(observed.recovered).toBe(start + 1_000);
  expect(cloudflare.creates()).toEqual([]);
});

it('returns limited when getAlarm rejects on a warm limit refusal and recovers later', async () => {
  const start = 1_800_167_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await seedExpiredActiveTokens(cloudflare, DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING, start);

  const observed = await runInDurableObject(stub(), async (instance, state) => {
    await state.storage.deleteAlarm();
    const getAlarm = vi
      .spyOn(state.storage, 'getAlarm')
      .mockRejectedValue(new Error('seeded getAlarm failure'));
    try {
      const limited = await instance.mint(mintRequest());
      getAlarm.mockRestore();
      const afterFailure = await state.storage.getAlarm();
      const next = await instance.mint(mintRequest());
      const recovered = await state.storage.getAlarm();
      return { limited, afterFailure, next, recovered };
    } finally {
      getAlarm.mockRestore();
    }
  });

  expect(observed.limited).toEqual({
    status: 'limited',
    reason: 'account_limit',
    retryAfterSeconds: DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
  });
  expect(observed.afterFailure).toBeNull();
  expect(observed.next).toEqual({
    status: 'limited',
    reason: 'account_limit',
    retryAfterSeconds: DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
  });
  expect(observed.recovered).toBe(start + 1_000);
  expect(cloudflare.creates()).toEqual([]);
});

it('recovers alarm scheduling on the next mint after a transient cold-start setAlarm failure', async () => {
  const start = 1_800_170_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await seedExpiredActiveTokens(cloudflare, DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING, start);

  const observed = await runInDurableObject(stub(), async (_instance, state) => {
    let initialization = Promise.resolve();
    const block = vi.spyOn(state, 'blockConcurrencyWhile').mockImplementation(((
      callback: () => void | Promise<void>
    ) => {
      initialization = Promise.resolve(callback());
      return initialization;
    }) as typeof state.blockConcurrencyWhile);
    const setAlarm = vi
      .spyOn(state.storage, 'setAlarm')
      .mockRejectedValue(new Error('seeded setAlarm failure'));
    try {
      const instance = new DeployTokenDO(state, env);
      await initialization;
      const afterFailedStart = await state.storage.getAlarm();
      setAlarm.mockRestore();
      const limited = await instance.mint(mintRequest());
      const recovered = await state.storage.getAlarm();
      return { afterFailedStart, limited, recovered };
    } finally {
      block.mockRestore();
      setAlarm.mockRestore();
    }
  });

  expect(observed.afterFailedStart).toBeNull();
  expect(observed.limited).toEqual({
    status: 'limited',
    reason: 'account_limit',
    retryAfterSeconds: DEPLOY_TOKEN_ACCOUNT_LIMIT_RETRY_AFTER_SECONDS,
  });
  expect(observed.recovered).toBe(start + 1_000);
  expect(cloudflare.creates()).toEqual([]);
});

it('recovers alarm scheduling on the next mint after a transient pre-arm setAlarm failure', async () => {
  const start = 1_800_180_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});

  const observed = await runInDurableObject(stub(), async (instance, state) => {
    const setAlarm = vi
      .spyOn(state.storage, 'setAlarm')
      .mockRejectedValueOnce(new Error('seeded setAlarm failure'));
    try {
      let failure: unknown;
      try {
        await instance.mint(mintRequest());
      } catch (error) {
        failure = error;
      }
      const afterFailure = await state.storage.getAlarm();
      setAlarm.mockRestore();
      const next = await instance.mint({
        ...mintRequest(),
        caller: { ...CALLER, workload: 'ci-deploy-unknown' },
      });
      const recovered = await state.storage.getAlarm();
      return { failure, afterFailure, next, recovered };
    } finally {
      setAlarm.mockRestore();
    }
  });

  expect(String(observed.failure)).toContain('seeded setAlarm failure');
  expect(observed.afterFailure).toBeNull();
  expect(observed.next).toEqual({ status: 'refused', reason: 'grant_not_allowed' });
  expect(observed.recovered).toBe(start + DEPLOY_TOKEN_MINT_BUDGET_MS);
  expect(cloudflare.calls).toEqual([]);
});

it('preserves a live throttled alarm on cold start when unattempted deletions remain', async () => {
  const start = 1_800_190_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await seedExpiredActiveTokens(cloudflare, DEPLOY_TOKEN_DELETES_PER_ALARM + 2, start);

  await alarmNow();
  expect(cloudflare.deletes()).toHaveLength(DEPLOY_TOKEN_DELETES_PER_ALARM);
  expect(await currentAlarm()).toBe(start + DEPLOY_TOKEN_DELETE_RETRY_MS);

  expect(await coldStartAlarm()).toBe(start + DEPLOY_TOKEN_DELETE_RETRY_MS);
  expect(await currentAlarm()).toBe(start + DEPLOY_TOKEN_DELETE_RETRY_MS);
  expect(cloudflare.deletes()).toHaveLength(DEPLOY_TOKEN_DELETES_PER_ALARM);
});

it('preserves a live 429 retry alarm on cold start when unattempted deletions remain', async () => {
  const start = 1_800_200_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  cloudflare.setDeleteStatus(429);
  await seedExpiredActiveTokens(cloudflare, DEPLOY_TOKEN_DELETES_PER_ALARM + 2, start);

  await alarmNow();
  expect(cloudflare.deletes()).toHaveLength(DEPLOY_TOKEN_DELETES_PER_ALARM);
  expect(await currentAlarm()).toBe(start + 120_000);

  expect(await coldStartAlarm()).toBe(start + 120_000);
  expect(await currentAlarm()).toBe(start + 120_000);
});

it('replaces an earlier stored alarm with an active 429 Retry-After hold on a non-alarm creation', async () => {
  const start = 1_800_205_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  cloudflare.setCreateStatus(429);
  await runInDurableObject(stub(), async (_instance, state) => {
    await state.storage.setAlarm(start + 10_000);
  });

  const throttled = await stub().mint(mintRequest());
  expect(throttled).toMatchObject({ status: 'unavailable' });
  expect(cloudflare.creates()).toHaveLength(1);
  expect(await currentAlarm()).toBe(start + 90_000);
  expect(await coldStartAlarm()).toBe(start + 90_000);
});

it('keeps the owed-deletion retry throttle when mint recovers a missing alarm', async () => {
  const start = 1_800_210_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});

  await runInDurableObject(stub(), async instance => {
    await instance.alarm();
  });
  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO deploy_token (token_id, workload, caller, run_id, permission_set, state, created_at, expires_at, delete_cause, delete_retry_at, intended_scripts, intended_routes, zones) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      tokenIdFor(1),
      'ci-deploy-other',
      callerJson('ci-deploy-other'),
      '1',
      'bouncer-deploy',
      'failed',
      start - 7_200_000,
      start - 3_600_000,
      'expired',
      null,
      '[]',
      '[]',
      '[]'
    );
  });

  const observed = await runInDurableObject(stub(), async (instance, state) => {
    vi.setSystemTime(start + 5_000);
    const setAlarm = vi
      .spyOn(state.storage, 'setAlarm')
      .mockRejectedValueOnce(new Error('seeded setAlarm failure'));
    try {
      await instance.mint(mintRequest()).catch(() => undefined);
      setAlarm.mockRestore();
      const next = await instance.mint({
        ...mintRequest(),
        caller: { ...CALLER, workload: 'ci-deploy-unknown' },
      });
      const recovered = await state.storage.getAlarm();
      return { next, recovered };
    } finally {
      setAlarm.mockRestore();
    }
  });

  expect(observed.next).toEqual({ status: 'refused', reason: 'grant_not_allowed' });
  expect(observed.recovered).toBe(start + DEPLOY_TOKEN_DELETE_RETRY_MS);
  expect(cloudflare.creates()).toEqual([]);
});

it('recovers a missing alarm on the next revoke after revoke scheduling fails', async () => {
  const start = 1_800_220_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const minted = await stub().mint(mintRequest());
  if (minted.status !== 'minted') throw new Error(`expected a token, got ${minted.status}`);
  const priorAlarm = await currentAlarm();
  if (priorAlarm === null) throw new Error('expected the mint to arm an alarm');
  // Move past the cached mint alarm so the next schedule calls storage.setAlarm even though the
  // stored alarm was deleted out of band to simulate a missing alarm.
  vi.setSystemTime(priorAlarm + 1_000);

  const observed = await runInDurableObject(stub(), async (instance, state) => {
    await state.storage.deleteAlarm();
    const setAlarm = vi
      .spyOn(state.storage, 'setAlarm')
      .mockRejectedValueOnce(new Error('seeded setAlarm failure'));
    try {
      const revoked = await instance.revoke({
        environment: config.environment,
        caller: CALLER,
        tokenId: minted.tokenId,
      });
      const afterRevoke = await state.storage.getAlarm();
      setAlarm.mockRestore();
      const next = await instance.revoke({
        environment: config.environment,
        caller: CALLER,
        tokenId: tokenIdFor(99),
      });
      const recovered = await state.storage.getAlarm();
      return { revoked, afterRevoke, next, recovered };
    } finally {
      setAlarm.mockRestore();
    }
  });

  expect(observed.revoked).toEqual({ status: 'revoked' });
  expect(observed.afterRevoke).toBeNull();
  expect(observed.next).toEqual({ status: 'not_found', reason: 'unknown_token' });
  expect(observed.recovered).not.toBeNull();
  expect(cloudflare.deletes()).toHaveLength(1);
});

it('keeps a 429 Retry-After hold from mint across a restart', async () => {
  const start = 1_800_230_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  cloudflare.setCreateStatus(429);

  const throttled = await stub().mint(mintRequest());
  expect(throttled).toMatchObject({ status: 'unavailable', retryAfterSeconds: 90 });
  expect(cloudflare.creates()).toHaveLength(1);

  // Drop the stored alarm too, so cold-start recovery must schedule from the persisted hold.
  await runInDurableObject(stub(), (_instance, state) => state.storage.deleteAlarm());
  expect(await coldStartAlarm()).toBe(start + 90_000);

  cloudflare.setCreateStatus(200);
  const held = await stub().mint(mintRequest());
  expect(held).toEqual({ status: 'unavailable', retryAfterSeconds: 90 });
  expect(cloudflare.creates()).toHaveLength(1);

  vi.setSystemTime(start + 90_000);
  expect((await stub().mint(mintRequest())).status).toBe('minted');
  expect(cloudflare.creates()).toHaveLength(2);
});

it('keeps a 429 Retry-After hold from deletion across a restart', async () => {
  const start = 1_800_231_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  cloudflare.setDeleteStatus(429);
  await seedExpiredActiveTokens(cloudflare, 1, start);

  await alarmNow();
  expect(cloudflare.deletes()).toHaveLength(1);
  expect(await currentAlarm()).toBe(start + 120_000);

  await runInDurableObject(stub(), async (_instance, state) => {
    await state.storage.deleteAlarm();
    state.storage.sql.exec('UPDATE deploy_token SET delete_retry_at = 0');
  });
  expect(await coldStartAlarm()).toBe(start + 120_000);

  cloudflare.setDeleteStatus(200);
  vi.setSystemTime(start + 60_000);
  await alarmNow();
  expect(cloudflare.deletes()).toHaveLength(1);
  expect(cloudflare.tokens.size).toBe(1);
  expect(await currentAlarm()).toBe(start + 120_000);
});

it('keeps a create-only 503 Retry-After hold across a restart', async () => {
  const start = 1_800_232_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const existing = await stub().mint(mintRequest());
  if (existing.status !== 'minted') throw new Error(`expected a token, got ${existing.status}`);
  cloudflare.queueCreateResponse(
    () => new Response('overloaded', { status: 503, headers: { 'retry-after': '45' } })
  );

  const overloaded = await stub().mint(mintRequest());
  expect(overloaded).toEqual({ status: 'unavailable', retryAfterSeconds: 45 });
  expect(cloudflare.creates()).toHaveLength(2);

  await coldStartAlarm();
  const held = await stub().mint(mintRequest());
  expect(held).toEqual({ status: 'unavailable', retryAfterSeconds: 45 });
  expect(cloudflare.creates()).toHaveLength(2);

  const revoked = await runInDurableObject(stub(), (instance, _state) =>
    instance.revoke({
      environment: config.environment,
      caller: CALLER,
      tokenId: existing.tokenId,
    })
  );
  expect(revoked).toEqual({ status: 'revoked' });
  expect(cloudflare.deletes()).toHaveLength(1);

  vi.setSystemTime(start + 45_000);
  expect((await stub().mint(mintRequest())).status).toBe('minted');
  expect(cloudflare.creates()).toHaveLength(3);
});

it('preserves a near-term sweep requested by an unknown mint while a due sweep is listing', async () => {
  const start = 1_800_240_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await seedSweep(start);
  const release = cloudflare.holdLists();
  const alarm = alarmNow();
  await waitForListCalls(cloudflare, 1);

  cloudflare.setCreateStatus(502);
  expect(await stub().mint(nearDeadlineMintRequest())).toMatchObject({ status: 'unavailable' });
  const during = await sweepState();
  expect(during.pending_sweep_at).not.toBeNull();
  expect(during.pending_sweep_at).toBeGreaterThan(start + 30 * 60_000);

  release();
  await alarm;
  const after = await sweepState();
  expect(after.page).toBeNull();
  expect(after.pending_sweep_at).toBeNull();
  expect(after.next_sweep_at).toBe(during.pending_sweep_at);
  expect(after.next_sweep_at).toBeLessThan(start + 2 * 3600_000);
  expect(await currentAlarm()).toBeLessThan(start + 2 * 3600_000);
});

it('keeps a crashed-create orphan sweep requested while the sweep is already due', async () => {
  const start = 1_800_250_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const pendingExpiresAt = start - 1_000;
  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO deploy_token (token_id, workload, caller, run_id, permission_set, state, created_at, expires_at, intended_scripts, intended_routes, zones) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      null,
      'ci-deploy-other',
      callerJson('ci-deploy-other'),
      '1',
      'bouncer-deploy',
      'pending',
      start - 10_000,
      pendingExpiresAt,
      '[]',
      '[]',
      '[]'
    );
  });
  await seedSweep(start);

  await alarmNow();
  const expected =
    pendingExpiresAt + CLOUDFLARE_DEPLOY_MAX_TTL_SECONDS * 1000 + DEPLOY_TOKEN_EXPIRY_TOLERANCE_MS;
  expect(await sweepState()).toEqual({
    next_sweep_at: expected,
    page: null,
    pending_sweep_at: null,
  });
  expect(await currentAlarm()).toBeLessThan(start + 2 * 3600_000);
  const row = await runInDurableObject(stub(), (_instance, state) =>
    state.storage.sql
      .exec<{ state: string; outcome_unknown: number }>(
        'SELECT state, outcome_unknown FROM deploy_token'
      )
      .one()
  );
  expect(row).toEqual({ state: 'failed', outcome_unknown: 1 });
});

it('keeps a concurrently pulled-forward earlier sweep across a deferred listing retry', async () => {
  const start = 1_800_260_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await seedSweep(start);
  const earlier = start - 5_000;
  const release = cloudflare.holdLists();
  const alarm = alarmNow();
  await waitForListCalls(cloudflare, 1);

  await sqlInObject(`UPDATE deploy_token_sweep SET next_sweep_at = ${earlier}`);
  cloudflare.setListStatus(503);
  release();
  await alarm;
  const deferred = await sweepState();
  expect(deferred.pending_sweep_at).toBe(earlier);
  expect(deferred.next_sweep_at).toBeGreaterThan(start);
  expect(deferred.page).toBe(1);
});

it('preserves a pending sweep across a restart while continuing a multi-page sweep', async () => {
  const start = 1_800_270_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (let index = 0; index < DEPLOY_TOKEN_SWEEP_PAGE_SIZE; index += 1) {
    cloudflare.tokens.set(tokenIdFor(100 + index), {
      name: `someone-elses-token-${index}`,
      expiresOn: '',
    });
  }
  await seedSweep(start);
  const releasePageOne = cloudflare.holdLists();
  const releasePageTwo = cloudflare.holdLists();
  const alarm = alarmNow();
  await waitForListCalls(cloudflare, 1);

  cloudflare.setCreateStatus(502);
  expect(await stub().mint(nearDeadlineMintRequest())).toMatchObject({ status: 'unavailable' });
  const pendingAt = (await sweepState()).pending_sweep_at;
  expect(pendingAt).not.toBeNull();
  expect(pendingAt).toBeGreaterThan(start + 30 * 60_000);
  if (pendingAt === null) throw new Error('expected a pending sweep');

  releasePageOne();
  await waitForListCalls(cloudflare, 2);
  cloudflare.setListStatus(503);
  releasePageTwo();
  await alarm;
  const deferred = await sweepState();
  expect(deferred.page).toBe(2);
  expect(deferred.pending_sweep_at).toBe(pendingAt);
  expect(deferred.next_sweep_at).toBeGreaterThan(start);

  vi.setSystemTime(pendingAt + 1_000);
  await coldStartAlarm();
  cloudflare.setListStatus(200);
  await alarmNow();
  expect(await sweepState()).toEqual({
    next_sweep_at: pendingAt,
    page: null,
    pending_sweep_at: null,
  });
});

it('clears an already-due pending sweep before page 1 so a newer request is kept', async () => {
  const start = 1_800_280_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await seedSweep(start, start - 60_000);
  const release = cloudflare.holdLists();
  const alarm = alarmNow();
  await waitForListCalls(cloudflare, 1);

  expect((await sweepState()).pending_sweep_at).toBeNull();
  cloudflare.setCreateStatus(502);
  expect(await stub().mint(nearDeadlineMintRequest())).toMatchObject({ status: 'unavailable' });
  const during = await sweepState();
  expect(during.pending_sweep_at).not.toBeNull();
  expect(during.pending_sweep_at).toBeGreaterThan(start + 30 * 60_000);

  release();
  await alarm;
  const after = await sweepState();
  expect(after.next_sweep_at).toBe(during.pending_sweep_at);
  expect(after.pending_sweep_at).toBeNull();
  expect(after.page).toBeNull();
});

it('resets a continuation page when a request pulls the next sweep earlier', async () => {
  const start = 1_800_290_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const continuationAt = start + 3 * 3600_000;
  await seedSweep(continuationAt);
  await sqlInObject('UPDATE deploy_token_sweep SET page = 2');

  cloudflare.setCreateStatus(502);
  expect(await stub().mint(nearDeadlineMintRequest())).toMatchObject({ status: 'unavailable' });
  const state = await sweepState();
  expect(state.page).toBeNull();
  expect(state.next_sweep_at).toBeGreaterThan(start + 30 * 60_000);
  expect(state.next_sweep_at).toBeLessThan(continuationAt);
});

it('keeps the later of two follow-up sweeps requested while a sweep is listing', async () => {
  const start = 1_800_291_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await seedSweep(start);
  const release = cloudflare.holdLists();
  const alarm = alarmNow();
  await waitForListCalls(cloudflare, 1);

  cloudflare.setCreateStatus(502);
  expect(await stub().mint(nearDeadlineMintRequest())).toMatchObject({ status: 'unavailable' });
  const first = (await sweepState()).pending_sweep_at;
  expect(first).not.toBeNull();
  vi.setSystemTime(start + 10 * 60_000);
  expect(await stub().mint(nearDeadlineMintRequest())).toMatchObject({ status: 'unavailable' });
  const later = (await sweepState()).pending_sweep_at;
  expect(later).not.toBeNull();
  if (first === null || later === null) throw new Error('expected pending sweeps');
  expect(later).toBeGreaterThan(first);

  release();
  await alarm;
  const after = await sweepState();
  expect(after.page).toBeNull();
  expect(after.pending_sweep_at).toBeNull();
  expect(after.next_sweep_at).toBe(later);
});

it('preserves a later pending sweep when a concurrent pull-forward is deferred', async () => {
  const start = 1_800_292_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const pending = start + 60 * 60_000;
  await seedSweep(start, pending);
  const release = cloudflare.holdLists();
  const alarm = alarmNow();
  await waitForListCalls(cloudflare, 1);

  const earlier = start - 5_000;
  await sqlInObject(`UPDATE deploy_token_sweep SET next_sweep_at = ${earlier}`);
  cloudflare.setListStatus(503);
  release();
  await alarm;
  const deferred = await sweepState();
  expect(deferred.pending_sweep_at).toBe(pending);
  expect(deferred.next_sweep_at).toBeGreaterThan(start);
});

it('clears an already-due pending sweep on a page 1 retry', async () => {
  const start = 1_800_293_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await seedSweep(start, start - 60_000);
  await sqlInObject('UPDATE deploy_token_sweep SET page = 1');

  await alarmNow();
  const after = await sweepState();
  expect(after.next_sweep_at).toBe(start + DEPLOY_TOKEN_SWEEP_INTERVAL_MS);
  expect(after.pending_sweep_at).toBeNull();
  expect(after.page).toBeNull();
});

it('keeps released list gates in order for later list calls', async () => {
  const start = 1_800_294_000_000;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const cloudflare = installFakes(github);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (let index = 0; index < DEPLOY_TOKEN_SWEEP_PAGE_SIZE; index += 1) {
    cloudflare.tokens.set(tokenIdFor(200 + index), {
      name: `someone-elses-token-${index}`,
      expiresOn: '',
    });
  }
  await seedSweep(start);
  const releasePageOne = cloudflare.holdLists();
  const releasePageTwo = cloudflare.holdLists();
  releasePageOne();

  const alarm = alarmNow();
  await waitForListCalls(cloudflare, 2);
  releasePageTwo();
  await alarm;
  expect(listCalls(cloudflare)).toHaveLength(2);
  const after = await sweepState();
  expect(after.page).toBeNull();
  expect(after.pending_sweep_at).toBeNull();
  expect(after.next_sweep_at).toBeGreaterThanOrEqual(start + DEPLOY_TOKEN_SWEEP_INTERVAL_MS);
  expect(after.next_sweep_at).toBeLessThan(
    start + DEPLOY_TOKEN_SWEEP_INTERVAL_MS + DEPLOY_TOKEN_DELETE_RETRY_MS
  );
});

it('clears expired or malformed persisted holds on cold start', async () => {
  const start = 1_800_233_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);
  installFakes(github);

  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.kv.put('cloudflare_hold_until', start - 1_000);
    state.storage.kv.put('cloudflare_create_hold_until', 'malformed');
  });
  await coldStartAlarm();
  const afterFirstRestart = await runInDurableObject(stub(), (_instance, state) => ({
    globalHold: state.storage.kv.get('cloudflare_hold_until'),
    createHold: state.storage.kv.get('cloudflare_create_hold_until'),
  }));
  expect(afterFirstRestart).toEqual({ globalHold: undefined, createHold: undefined });

  await runInDurableObject(stub(), (_instance, state) => {
    state.storage.kv.put('cloudflare_hold_until', Number.NaN);
  });
  await coldStartAlarm();
  const afterSecondRestart = await runInDurableObject(stub(), (_instance, state) =>
    state.storage.kv.get('cloudflare_hold_until')
  );
  expect(afterSecondRestart).toBeUndefined();
  expect((await stub().mint(mintRequest())).status).toBe('minted');
});
