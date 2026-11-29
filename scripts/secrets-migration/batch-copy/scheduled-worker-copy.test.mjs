import assert from 'node:assert/strict';
import test from 'node:test';

import { createManifest } from './manifest.mjs';
import { runScheduledWorkerCopy } from './scheduled-worker-copy.mjs';

const worker = { runtime: 'workers', service: 'fixture-service', environment: 'staging' };
const otherEnvironment = { ...worker, environment: 'production' };
const vercel = { ...worker, runtime: 'vercel' };
const manifest = createManifest([
  {
    ...worker,
    source: 'FIXTURE_Z',
    destination: '/migration-temp/workers/fixture-service/FIXTURE_Z',
  },
  {
    ...worker,
    source: 'FIXTURE_A',
    destination: '/migration-temp/workers/fixture-service/FIXTURE_A',
  },
  {
    ...otherEnvironment,
    source: 'FIXTURE_OTHER',
    destination: '/migration-temp/workers/fixture-service/FIXTURE_OTHER',
  },
  {
    ...vercel,
    source: 'FIXTURE_VERCEL',
    destination: '/migration-temp/vercel/fixture-service/staging/FIXTURE_VERCEL',
  },
]);
const id = 'fixture-batch';
const notBefore = 1_800_000_000_000;
const expiresAt = notBefore + 60_000;
const claimRequest = {
  key: 'batch-copy/fixture-batch/workers/fixture-service/staging',
  notBefore,
  expiresAt,
};

function fixture({
  confirm = () => 'created',
  read = () => 'synthetic-value',
  write = () => 'created',
} = {}) {
  const claims = [];
  const reads = [];
  const writes = [];
  const input = {
    manifest,
    batch: { id, scope: worker },
    attestation: { batchId: id, scope: worker },
    activation: { armed: true, notBefore, expiresAt },
    scheduledAt: notBefore,
    now: () => notBefore,
    isEnabled: () => true,
    createClaim(claim) {
      claims.push(claim);
      return confirm();
    },
    readApprovedSource(name) {
      reads.push(name);
      return read();
    },
    createAtApprovedDestination({ destination, environment }) {
      writes.push({ destination, environment });
      return write();
    },
  };
  return { input, claims, reads, writes };
}

test('refuses unarmed, unattested, expired, or non-Worker scopes without a claim or copy', async () => {
  for (const [overrides, outcome] of [
    [{ activation: undefined }, 'unarmed'],
    [{ attestation: undefined }, 'scope_mismatch'],
    [{ attestation: { batchId: id, scope: otherEnvironment } }, 'scope_mismatch'],
    [{ scheduledAt: expiresAt }, 'outside_window'],
    [
      { batch: { id, scope: vercel }, attestation: { batchId: id, scope: vercel } },
      'scope_mismatch',
    ],
  ]) {
    const { input, claims, reads, writes } = fixture();
    assert.deepEqual(await runScheduledWorkerCopy({ ...input, ...overrides }), { outcome });
    assert.deepEqual([claims, reads, writes], [[], [], []]);
  }
});

test('never reads on a reused, refused, or unconfirmed claim', async () => {
  for (const [confirm, outcome] of [
    [() => 'exists', 'already_claimed'],
    [() => 'refused', 'claim_unconfirmed'],
    [() => ({ outcome: 'created' }), 'claim_unconfirmed'],
    [
      async () => {
        throw new Error('synthetic claim diagnostic');
      },
      'claim_unconfirmed',
    ],
  ]) {
    const { input, claims, reads, writes } = fixture({ confirm });
    assert.deepEqual(await runScheduledWorkerCopy(input), { outcome });
    assert.deepEqual(claims, [claimRequest]);
    assert.deepEqual([reads, writes], [[], []]);
  }
});

test('an expired confirmation does not start the reviewed-row runner', async () => {
  let time = notBefore;
  const { input, claims, reads, writes } = fixture({
    confirm() {
      time = expiresAt;
      return 'created';
    },
  });
  input.now = () => time;

  assert.deepEqual(await runScheduledWorkerCopy(input), { outcome: 'outside_window' });
  assert.deepEqual(claims, [claimRequest]);
  assert.deepEqual([reads, writes], [[], []]);
});

test('disarming while the claim is pending prevents all source and destination access', async () => {
  let enabled = true;
  const { promise, resolve } = Promise.withResolvers();
  const { input, claims, reads, writes } = fixture({ confirm: () => promise });
  input.isEnabled = () => enabled;

  const pending = runScheduledWorkerCopy(input);
  enabled = false;
  resolve('created');

  assert.deepEqual(await pending, { outcome: 'inactive' });
  assert.deepEqual(claims, [claimRequest]);
  assert.deepEqual([reads, writes], [[], []]);
});

test('disarming during a named source read prevents destination access', async () => {
  let enabled = true;
  const { input, claims, reads, writes } = fixture({
    async read() {
      enabled = false;
      return 'synthetic-value';
    },
  });
  input.isEnabled = () => enabled;

  assert.deepEqual(await runScheduledWorkerCopy(input), { outcome: 'inactive' });
  assert.deepEqual(claims, [claimRequest]);
  assert.deepEqual(reads, ['FIXTURE_Z']);
  assert.deepEqual(writes, []);
});

test('requires a live enable check that returns literal true', async () => {
  for (const [isEnabled, outcome] of [
    [undefined, 'invalid_adapter'],
    [() => 'true', 'inactive'],
    [
      async () => {
        throw new Error('synthetic enable diagnostic');
      },
      'inactive',
    ],
  ]) {
    const { input, claims, reads, writes } = fixture();
    assert.deepEqual(await runScheduledWorkerCopy({ ...input, isEnabled }), { outcome });
    assert.deepEqual(claims, outcome === 'inactive' ? [claimRequest] : []);
    assert.deepEqual([reads, writes], [[], []]);
  }
});

test('the deadline is checked after awaiting the live enable signal', async () => {
  let time = notBefore;
  const { input, claims, reads, writes } = fixture();
  input.now = () => time;
  input.isEnabled = async () => {
    time = expiresAt;
    return true;
  };

  assert.deepEqual(await runScheduledWorkerCopy(input), { outcome: 'inactive' });
  assert.deepEqual(claims, [claimRequest]);
  assert.deepEqual([reads, writes], [[], []]);
});

test('the admitted deadline stops a destination create after a named source read', async () => {
  let time = notBefore;
  const { input, claims, reads, writes } = fixture({
    async read() {
      time = expiresAt;
      return 'synthetic-value';
    },
  });
  input.now = () => time;

  assert.deepEqual(await runScheduledWorkerCopy(input), { outcome: 'inactive' });
  assert.deepEqual(claims, [claimRequest]);
  assert.equal(reads.length, 1);
  assert.deepEqual(writes, []);
});

test('expiry after a confirmed create stops the next source read and returns no receipt', async () => {
  let time = notBefore;
  const { input, claims, reads, writes } = fixture({
    write() {
      time = expiresAt;
      return 'created';
    },
  });
  input.now = () => time;

  assert.deepEqual(await runScheduledWorkerCopy(input), { outcome: 'inactive' });
  assert.deepEqual(claims, [claimRequest]);
  assert.equal(reads.length, 1);
  assert.equal(writes.length, 1);
});

test('awaits confirmed claim, then copies only the admitted scope and returns bare names', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const { input, claims, reads, writes } = fixture({ confirm: () => promise });
  const pending = runScheduledWorkerCopy(input);
  assert.deepEqual(claims, [claimRequest]);
  assert.deepEqual([reads, writes], [[], []]);

  input.batch.scope = otherEnvironment;
  resolve('created');
  assert.deepEqual(await pending, { outcome: 'copied', names: ['FIXTURE_Z', 'FIXTURE_A'] });
  assert.deepEqual(reads.sort(), ['FIXTURE_A', 'FIXTURE_Z']);
  assert.deepEqual(writes.map(({ destination }) => destination).sort(), [
    '/migration-temp/workers/fixture-service/FIXTURE_A',
    '/migration-temp/workers/fixture-service/FIXTURE_Z',
  ]);
  assert.deepEqual(
    writes.map(({ environment }) => environment),
    ['staging', 'staging']
  );
});
