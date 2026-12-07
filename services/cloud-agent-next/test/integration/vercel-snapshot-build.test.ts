import { env, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';

const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const CREDENTIAL_ID = '22222222-2222-4222-8222-222222222222';
const BUILD_GENERATION = '33333333-3333-4333-8333-333333333333';
const NEXT_GENERATION = '44444444-4444-4444-8444-444444444444';

const ownership = {
  organization_id: ORGANIZATION_ID,
  owner_type: 'org',
  credential_id: CREDENTIAL_ID,
  build_generation: BUILD_GENERATION,
};

function buildStub() {
  const namespace = env.VERCEL_SNAPSHOT_BUILD;
  if (namespace === undefined) throw new Error('VERCEL_SNAPSHOT_BUILD is not bound');
  return namespace.getByName(ORGANIZATION_ID);
}

function insertBuild(
  storage: DurableObjectStorage,
  buildGeneration: string,
  step: 'confirm_terminal' | 'validating_access',
  timestamp: number
) {
  storage.sql.exec(
    `INSERT INTO vercel_snapshot_builds
       (organization_id, owner_type, credential_id, build_generation, runtime_build_id, step,
        builder_name, builder_operation_id, validator_name, validator_operation_id,
        created_at, updated_at)
     VALUES (?, 'org', ?, ?, 'runtime-test', ?,
             'builder', 'op-builder', 'validator', 'op-validator', ?, ?)`,
    ORGANIZATION_ID,
    CREDENTIAL_ID,
    buildGeneration,
    step,
    timestamp,
    timestamp
  );
}

afterEach(async () => {
  await reset();
});

describe('VercelSnapshotBuild terminal cleanup', () => {
  it('reclaims the whole database and alarm, then restores the schema for the next build', async () => {
    const stub = buildStub();
    const observed = await runInDurableObject(stub, async (instance, state) => {
      const now = Date.now();
      insertBuild(state.storage, BUILD_GENERATION, 'confirm_terminal', now);
      // A key outside the build table proves the cleanup is deleteAll(), not a
      // row delete that happens to empty the table.
      await state.storage.put('terminal-canary', 'present');
      await state.storage.setAlarm(now + 60_000);

      const erased = await instance['erase'](ownership);
      const afterErase = {
        rows: state.storage.sql
          .exec('SELECT count(*) AS count FROM vercel_snapshot_builds')
          .one().count,
        alarm: await state.storage.getAlarm(),
        canary: await state.storage.get('terminal-canary'),
        // The schema must exist again: a missing table throws here.
        loaded: instance['load'](),
        repeated: await instance['erase'](ownership),
      };

      // The rebuilt schema accepts the next build generation on this instance.
      insertBuild(state.storage, NEXT_GENERATION, 'validating_access', Date.now());
      return {
        erased,
        ...afterErase,
        rebuilt: instance['load']()?.build_generation,
      };
    });

    expect(observed).toEqual({
      erased: true,
      rows: 0,
      alarm: null,
      canary: undefined,
      loaded: undefined,
      repeated: false,
      rebuilt: NEXT_GENERATION,
    });
  });
});
