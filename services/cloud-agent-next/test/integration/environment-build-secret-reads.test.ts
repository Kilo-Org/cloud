import { env, reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EnvironmentBuild } from '../../src/environment-build/environment-build-do.js';
import type { BuildStore } from '../../src/environment-build/store.js';
import type { Env } from '../../src/types.js';
import {
  ENVIRONMENT_SECRET_READ_TTL_MS,
  hasRecentEnvironmentSecretRead,
  recordEnvironmentSecretRead,
} from '../../src/environment-secret-reads.js';

type Namespace = DurableObjectNamespace<EnvironmentBuild>;
const namespace = (env as unknown as { ENVIRONMENT_BUILD: Namespace }).ENVIRONMENT_BUILD;
const workerEnv = { ENVIRONMENT_BUILD: namespace } as unknown as Pick<Env, 'ENVIRONMENT_BUILD'>;

// User ids are case-sensitive. Organization ids and environment ids are UUIDs and canonical
// lowercase; the repeated first byte marks these two constants as invented fixtures.
const USER = { type: 'user' as const, id: 'Owner-Case-Sensitive' };
const OTHER_USER = { type: 'user' as const, id: 'owner-other' };
const ORG = { type: 'organization' as const, id: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE' };
const OTHER_ORG = { type: 'organization' as const, id: 'BBBBBBBB-CCCC-4DDD-8EEE-FFFFFFFFFFFF' };

/** The DO's marker state, read without a build: the alarm, the next expiry and the binding. */
function markerState(stub: DurableObjectStub<EnvironmentBuild>) {
  return runInDurableObject(stub, async (instance, state) => {
    const host = instance as unknown as { store: BuildStore };
    return {
      alarm: await state.storage.getAlarm(),
      next: host.store.nextSecretReadExpiry(),
      bound: host.store.environment(),
    };
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('EnvironmentBuild secret-read markers', () => {
  it('shows a marker only to the owner and owner type that recorded it', async () => {
    const environmentId = crypto.randomUUID();
    const stub = namespace.getByName(environmentId);

    await recordEnvironmentSecretRead(workerEnv, USER, environmentId);
    await expect(hasRecentEnvironmentSecretRead(workerEnv, USER, environmentId)).resolves.toBe(
      true
    );
    await expect(
      hasRecentEnvironmentSecretRead(workerEnv, OTHER_USER, environmentId)
    ).resolves.toBe(false);

    await recordEnvironmentSecretRead(workerEnv, ORG, environmentId);
    await expect(hasRecentEnvironmentSecretRead(workerEnv, ORG, environmentId)).resolves.toBe(true);
    await expect(hasRecentEnvironmentSecretRead(workerEnv, OTHER_ORG, environmentId)).resolves.toBe(
      false
    );
    // A user whose id happens to equal the organization UUID is a different owner type.
    await expect(
      hasRecentEnvironmentSecretRead(workerEnv, { type: 'user', id: ORG.id }, environmentId)
    ).resolves.toBe(false);
    // The first owner's marker survives another owner's read.
    await expect(hasRecentEnvironmentSecretRead(workerEnv, USER, environmentId)).resolves.toBe(
      true
    );

    const state = await markerState(stub);
    expect(state.bound).toBeNull();
    expect(state.alarm).not.toBeNull();
    expect(state.alarm! - Date.now()).toBeGreaterThan(4 * 60_000);
    expect(state.alarm! - Date.now()).toBeLessThanOrEqual(ENVIRONMENT_SECRET_READ_TTL_MS);
  });

  it('normalizes organization and environment UUIDs but keeps user ids case-sensitive', async () => {
    const environmentId = crypto.randomUUID().toUpperCase();
    await recordEnvironmentSecretRead(
      workerEnv,
      { type: 'organization', id: ORG.id.toUpperCase() },
      environmentId
    );

    // Recording through the upper-case path named the lower-case DO; only that proves it.
    await expect(
      hasRecentEnvironmentSecretRead(
        workerEnv,
        { type: 'organization', id: ORG.id.toLowerCase() },
        environmentId.toLowerCase()
      )
    ).resolves.toBe(true);
    await expect(
      hasRecentEnvironmentSecretRead(workerEnv, { type: 'organization', id: ORG.id }, environmentId)
    ).resolves.toBe(true);

    await recordEnvironmentSecretRead(workerEnv, USER, environmentId);
    await expect(
      hasRecentEnvironmentSecretRead(
        workerEnv,
        { type: 'user', id: USER.id.toLowerCase() },
        environmentId
      )
    ).resolves.toBe(false);
    await expect(hasRecentEnvironmentSecretRead(workerEnv, USER, environmentId)).resolves.toBe(
      true
    );
  });

  it('expires a marker at its TTL and keeps the later expiry when one owner reads twice', async () => {
    const now = Date.now() + 86_400_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const stub = namespace.getByName(crypto.randomUUID());
      // A second read with a shorter TTL must not shorten the first marker.
      await stub.recordSecretRead({ ownerType: 'user', ownerId: USER.id, ttlMs: 30_000 });
      await stub.recordSecretRead({ ownerType: 'user', ownerId: USER.id, ttlMs: 1_000 });

      clock.mockReturnValue(now + 5_000);
      await expect(stub.hasRecentSecretRead({ ownerType: 'user', ownerId: USER.id })).resolves.toBe(
        true
      );

      clock.mockReturnValue(now + 30_000);
      await expect(stub.hasRecentSecretRead({ ownerType: 'user', ownerId: USER.id })).resolves.toBe(
        false
      );

      // A marker with a short TTL alone is gone once its TTL passes.
      await stub.recordSecretRead({ ownerType: 'user', ownerId: OTHER_USER.id, ttlMs: 1_000 });
      clock.mockReturnValue(now + 31_001);
      await expect(
        stub.hasRecentSecretRead({ ownerType: 'user', ownerId: OTHER_USER.id })
      ).resolves.toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('deletes its marker through the alarm on an environment that never ran a build', async () => {
    const now = Date.now() + 86_400_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const stub = namespace.getByName(crypto.randomUUID());
      await stub.recordSecretRead({ ownerType: 'user', ownerId: USER.id, ttlMs: 60_000 });

      const before = await markerState(stub);
      expect(before.bound).toBeNull();
      expect(before.next).toBe(now + 60_000);
      expect(before.alarm).toBe(now + 60_000);

      clock.mockReturnValue(now + 60_001);
      await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);

      await expect(stub.hasRecentSecretRead({ ownerType: 'user', ownerId: USER.id })).resolves.toBe(
        false
      );
      const after = await markerState(stub);
      expect(after.bound).toBeNull();
      expect(after.next).toBeNull();
      expect(after.alarm).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('re-arms the alarm for the next marker when one expiry is earlier', async () => {
    const now = Date.now() + 86_400_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const stub = namespace.getByName(crypto.randomUUID());
      await stub.recordSecretRead({ ownerType: 'user', ownerId: USER.id, ttlMs: 10_000 });
      await stub.recordSecretRead({ ownerType: 'user', ownerId: OTHER_USER.id, ttlMs: 120_000 });

      expect((await markerState(stub)).alarm).toBe(now + 10_000);

      clock.mockReturnValue(now + 10_001);
      await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);

      await expect(stub.hasRecentSecretRead({ ownerType: 'user', ownerId: USER.id })).resolves.toBe(
        false
      );
      await expect(
        stub.hasRecentSecretRead({ ownerType: 'user', ownerId: OTHER_USER.id })
      ).resolves.toBe(true);
      const after = await markerState(stub);
      expect(after.next).toBe(now + 120_000);
      expect(after.alarm).toBe(now + 120_000);
    } finally {
      clock.mockRestore();
    }
  });
});
