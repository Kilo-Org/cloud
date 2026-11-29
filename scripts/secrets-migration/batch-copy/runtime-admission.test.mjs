import assert from 'node:assert/strict';
import test from 'node:test';

import { createManifest } from './manifest.mjs';
import { runRuntimeAdmission } from './runtime-admission.mjs';

const worker = { runtime: 'workers', service: 'fixture-service', environment: 'production' };
const staging = { ...worker, environment: 'staging' };
const another = { ...worker, service: 'another-service' };
const vercel = { ...worker, runtime: 'vercel' };
const ci = { ...worker, runtime: 'ci' };
const rows = [worker, staging, another, vercel, ci].map(scope => {
  const target = scope.runtime === 'vercel' ? `/${scope.environment}` : '';
  return {
    ...scope,
    source: 'FIXTURE_SOURCE',
    destination: `/migration-temp/${scope.runtime}/${scope.service}${target}/FIXTURE_SOURCE`,
  };
});
const manifest = createManifest(rows);
const id = 'fixture-batch';
const notBefore = 1_800_000_000_000;
const expiresAt = notBefore + 3 * 60 * 60 * 1000;
const activation = { armed: true, notBefore, expiresAt };

function input(overrides) {
  return {
    manifest,
    batch: { id, scope: worker },
    attestation: { batchId: id, scope: worker },
    activation,
    scheduledAt: notBefore,
    now: () => notBefore,
    ...overrides,
  };
}

async function assertNoClaim(expected, overrides) {
  let calls = 0;
  const unexpected = () => calls++;
  assert.equal(
    await runRuntimeAdmission(input({ ...overrides, createClaim: unexpected, run: unexpected })),
    expected
  );
  assert.equal(calls, 0);
}

// This test double only models the storage contract. It is not an admission backend.
function fixtureStorage() {
  const records = new Set();
  return ({ key }) => {
    if (records.has(key)) return 'exists';
    records.add(key);
    return 'created';
  };
}

test('defaults off and requires an explicit own boolean arm', async () => {
  let clockReads = 0;
  for (const unarmed of [
    undefined,
    { ...activation, armed: false },
    { ...activation, armed: 'true' },
    Object.create(activation),
  ]) {
    await assertNoClaim('unarmed', { activation: unarmed, now: () => clockReads++ });
  }
  assert.equal(clockReads, 0);
});

test('requires a bounded explicit window and refuses stale or expired ticks', async () => {
  for (const invalid of [
    { armed: true },
    { ...activation, expiresAt: notBefore },
    { ...activation, expiresAt: expiresAt + 1 },
    { ...activation, notBefore: String(notBefore) },
    { ...activation, expiresAt: Infinity },
  ]) {
    await assertNoClaim('invalid_activation', { activation: invalid });
  }
  for (const invalid of [
    { now: () => notBefore - 1 },
    { now: () => expiresAt },
    { now: () => NaN },
    { scheduledAt: notBefore - 1 },
    { scheduledAt: expiresAt },
    { scheduledAt: String(notBefore) },
  ]) {
    await assertNoClaim('outside_window', invalid);
  }
});

test('requires the exact reviewed batch and runtime scope, even with matching source names', async () => {
  for (const attestation of [
    undefined,
    { batchId: 'another-batch', scope: worker },
    ...[staging, another, vercel, { ...worker, service: 'unreviewed-service' }].map(scope => ({
      batchId: id,
      scope,
    })),
    { batchId: id, scope: { ...worker, extra: 'not-scope' } },
  ]) {
    await assertNoClaim('scope_mismatch', { attestation });
  }
  for (const scope of [ci, { ...worker, service: 'unreviewed-service' }]) {
    await assertNoClaim('scope_mismatch', {
      batch: { id, scope },
      attestation: { batchId: id, scope },
    });
  }
});

test('gates each reviewed scheduler scope and passes only its rows and deadline to work', async () => {
  const claims = [];
  const work = [];
  const storage = fixtureStorage();
  const createClaim = claim => {
    claims.push(claim);
    return storage(claim);
  };
  const run = details => {
    work.push(details);
    return { ignored: 'fixture-work-payload' };
  };
  for (const scope of [worker, staging, vercel]) {
    assert.equal(
      await runRuntimeAdmission(
        input({
          batch: { id, scope },
          attestation: { batchId: id, scope: { ...scope } },
          createClaim,
          run,
        })
      ),
      'completed'
    );
  }
  assert.deepEqual(claims, [
    { key: 'batch-copy/fixture-batch/workers/fixture-service/production', notBefore, expiresAt },
    { key: 'batch-copy/fixture-batch/workers/fixture-service/staging', notBefore, expiresAt },
    { key: 'batch-copy/fixture-batch/vercel/fixture-service/production', notBefore, expiresAt },
  ]);
  assert.deepEqual(
    work,
    [rows[0], rows[1], rows[3]].map(row => ({ entries: [row], expiresAt }))
  );
});

test('refuses failed or ambiguous claim responses without calling work or returning details', async () => {
  let calls = 0;
  for (const createClaim of [
    () => undefined,
    () => false,
    () => ({ state: 'created', payload: 'fixture-storage-payload' }),
    async () => {
      throw new Error('fixture-storage-error');
    },
  ]) {
    assert.equal(
      await runRuntimeAdmission(input({ createClaim, run: () => calls++ })),
      'claim_unconfirmed'
    );
  }
  assert.equal(calls, 0);
});

test('waits for confirmed creation and admits just one of two distinct concurrent ticks', async () => {
  const storage = fixtureStorage();
  const confirm = Promise.withResolvers();
  let workCalls = 0;
  const createClaim = claim => {
    const status = storage(claim);
    return status === 'created' ? confirm.promise : status;
  };
  const args = input({ createClaim, run: () => workCalls++ });
  const first = runRuntimeAdmission(args);
  assert.equal(
    await runRuntimeAdmission({ ...args, scheduledAt: notBefore + 1, now: () => notBefore + 1 }),
    'already_claimed'
  );
  assert.equal(workCalls, 0);
  confirm.resolve('created');
  assert.equal(await first, 'completed');
  assert.equal(workCalls, 1);
  assert.equal(await runRuntimeAdmission(args), 'already_claimed');
  assert.equal(workCalls, 1);
});

test('rechecks time after claim and does not reacquire an expired admission', async () => {
  const storage = fixtureStorage();
  let time = notBefore;
  let workCalls = 0;
  const args = input({
    now: () => time,
    createClaim: claim => {
      const status = storage(claim);
      time = expiresAt;
      return status;
    },
    run: () => workCalls++,
  });
  assert.equal(await runRuntimeAdmission(args), 'outside_window');
  assert.equal(
    await runRuntimeAdmission({
      ...args,
      activation: { armed: true, notBefore: expiresAt, expiresAt: expiresAt + 60_000 },
      scheduledAt: expiresAt,
    }),
    'already_claimed'
  );
  assert.equal(workCalls, 0);
});

test('never releases a confirmed claim on work error or a committed claim on lost response', async () => {
  for (const losesResponse of [false, true]) {
    const createClaim = fixtureStorage();
    let workCalls = 0;
    const args = input({
      createClaim: claim => {
        const status = createClaim(claim);
        if (losesResponse) throw new Error('fixture-response-lost');
        return status;
      },
      run: async () => {
        workCalls++;
        throw new Error('fixture-work-error');
      },
    });
    assert.equal(
      await runRuntimeAdmission(args),
      losesResponse ? 'claim_unconfirmed' : 'work_failed'
    );
    assert.equal(
      await runRuntimeAdmission({ ...args, createClaim, scheduledAt: notBefore + 1 }),
      'already_claimed'
    );
    assert.equal(workCalls, losesResponse ? 0 : 1);
  }
});
