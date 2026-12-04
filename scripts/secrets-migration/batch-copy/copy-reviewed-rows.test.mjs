import assert from 'node:assert/strict';
import test from 'node:test';

import { copyReviewedRows } from './copy-reviewed-rows.mjs';
import { createManifest } from './manifest.mjs';

const scope = { runtime: 'vercel', service: 'fixture-web', environment: 'staging' };
const alpha = '/migration-temp/vercel/fixture-web/staging/FIXTURE_ALPHA';
const beta = '/migration-temp/vercel/fixture-web/staging/FIXTURE_BETA';
const gamma = '/migration-temp/vercel/fixture-web/staging/FIXTURE_GAMMA';
const reviewed = [
  { ...scope, source: 'FIXTURE_ALPHA', destination: alpha },
  { ...scope, source: 'FIXTURE_BETA', destination: beta },
];
const manifest = createManifest([
  ...reviewed,
  {
    ...scope,
    environment: 'production',
    source: 'FIXTURE_ALPHA',
    destination: '/migration-temp/vercel/fixture-web/production/FIXTURE_ALPHA',
  },
]);
const firstValue = '  synthetic \u0000 café\r\n';
const secondValue = '\t synthetic two \n';

async function rejectWithFixtureDetail() {
  throw new Error(firstValue);
}

function fixture() {
  const calls = [];
  const input = {
    manifest,
    scope,
    isActive() {
      calls.push(['active']);
      return true;
    },
    async readApprovedSource(...args) {
      calls.push(['read', ...args]);
      return args[0] === 'FIXTURE_ALPHA' ? firstValue : secondValue;
    },
    async createAtApprovedDestination(...args) {
      calls.push(['create', ...args]);
      await Promise.resolve();
      calls.push(['confirmed']);
      return 'created';
    },
  };
  return { calls, input };
}

test('copies the exact admitted rows in series and returns a bare names-only receipt', async () => {
  const { calls, input } = fixture();
  const receipt = await copyReviewedRows(input);
  assert.deepEqual(calls, [
    ['active'],
    ['read', 'FIXTURE_ALPHA'],
    ['active'],
    ['create', { destination: alpha, environment: 'staging', value: firstValue }],
    ['confirmed'],
    ['active'],
    ['read', 'FIXTURE_BETA'],
    ['active'],
    ['create', { destination: beta, environment: 'staging', value: secondValue }],
    ['confirmed'],
  ]);
  assert.deepEqual(receipt, { outcome: 'copied', names: ['FIXTURE_ALPHA', 'FIXTURE_BETA'] });
  assert.deepEqual(manifest.validateReceipt(scope, scope, receipt.names), receipt.names);
});

test('refuses an unreviewed scope without issuing an empty receipt or touching a source', async () => {
  const { calls, input } = fixture();
  assert.deepEqual(
    await copyReviewedRows({ ...input, scope: { ...scope, service: 'unreviewed' } }),
    { outcome: 'scope_mismatch' }
  );
  assert.deepEqual(calls, []);
});

test('fails closed when activation denies work, is not a boolean, or throws', async () => {
  const { calls, input } = fixture();
  for (const isActive of [() => false, () => 1, rejectWithFixtureDetail]) {
    assert.deepEqual(await copyReviewedRows({ ...input, isActive }), { outcome: 'inactive' });
  }
  assert.deepEqual(calls, []);
});

test('checks the deadline again after reading and does not Create after expiry', async () => {
  const { calls, input } = fixture();
  let active = true;
  assert.deepEqual(
    await copyReviewedRows({
      ...input,
      isActive: () => active,
      async readApprovedSource(name) {
        const value = await input.readApprovedSource(name);
        active = false;
        return value;
      },
    }),
    { outcome: 'inactive' }
  );
  assert.deepEqual(calls, [['read', 'FIXTURE_ALPHA']]);
});

test('missing values and reader errors stop before any Create', async () => {
  for (const [read, expected] of [
    [() => undefined, 'missing_source'],
    [() => '', 'missing_source'],
    [rejectWithFixtureDetail, 'read_failed'],
  ]) {
    const { calls, input } = fixture();
    assert.deepEqual(
      await copyReviewedRows({
        ...input,
        readApprovedSource(name) {
          calls.push(['read', name]);
          return read();
        },
      }),
      { outcome: expected }
    );
    assert.deepEqual(calls, [['active'], ['read', 'FIXTURE_ALPHA']]);
  }
});

for (const [failure, failCreate, expected] of [
  ['conflict', () => 'conflict', 'conflict'],
  ['ambiguous result', () => ({ outcome: 'created', detail: secondValue }), 'write_unconfirmed'],
  ['throw', rejectWithFixtureDetail, 'write_unconfirmed'],
]) {
  test(`stops after a Create ${failure} without retrying or returning a partial receipt`, async () => {
    const { calls, input } = fixture();
    const receipt = await copyReviewedRows({
      ...input,
      manifest: createManifest([
        ...reviewed,
        { ...scope, source: 'FIXTURE_GAMMA', destination: gamma },
      ]),
      createAtApprovedDestination(request) {
        if (request.destination === alpha) return input.createAtApprovedDestination(request);
        calls.push(['create', request]);
        return failCreate();
      },
    });
    assert.deepEqual(receipt, { outcome: expected });
    assert.deepEqual(calls, [
      ['active'],
      ['read', 'FIXTURE_ALPHA'],
      ['active'],
      ['create', { destination: alpha, environment: 'staging', value: firstValue }],
      ['confirmed'],
      ['active'],
      ['read', 'FIXTURE_BETA'],
      ['active'],
      ['create', { destination: beta, environment: 'staging', value: secondValue }],
    ]);
  });
}
