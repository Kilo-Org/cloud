import assert from 'node:assert/strict';
import test from 'node:test';

import { createManifest } from './manifest.mjs';

const production = { runtime: 'workers', service: 'fixture-worker', environment: 'production' };
const staging = { ...production, environment: 'staging' };
const vercel = { runtime: 'vercel', service: 'fixture-web', environment: 'production' };
const ci = { runtime: 'ci', service: 'fixture-ci', environment: 'staging' };
const first = 'FIXTURE_ALPHA';
const second = 'FIXTURE_BETA';
const other = 'FIXTURE_GAMMA';

function entry(scope, source) {
  const target = scope.runtime === 'vercel' ? `/${scope.environment}` : '';
  return {
    ...scope,
    source,
    destination: `/migration-temp/${scope.runtime}/${scope.service}${target}/${source}`,
  };
}

const reviewedEntries = [
  entry(production, first),
  entry(production, second),
  entry(staging, first),
  entry(staging, second),
  entry(vercel, other),
  entry(ci, first),
];
const manifest = createManifest(reviewedEntries);

test('selects only the reviewed entries for each exact runtime, service and environment', () => {
  assert.deepEqual(manifest.entriesFor(production), reviewedEntries.slice(0, 2));
  assert.deepEqual(manifest.entriesFor(staging), reviewedEntries.slice(2, 4));
  assert.equal(
    manifest.entriesFor(staging)[0].destination,
    '/migration-temp/workers/fixture-worker/FIXTURE_ALPHA'
  );
  assert.deepEqual(manifest.entriesFor(vercel), [reviewedEntries[4]]);
  assert.deepEqual(manifest.entriesFor(ci), [reviewedEntries[5]]);
  for (const scope of [
    { ...production, service: 'unreviewed-worker' },
    { ...vercel, environment: 'staging' },
    { ...production, runtime: 'vercel' },
  ]) {
    assert.throws(() => manifest.entriesFor(scope), /Unreviewed copy scope/);
  }
});

test('editing caller-owned inputs and returned lists cannot expand review', () => {
  const original = entry(production, first);
  const copy = createManifest([original]);
  Object.assign(original, entry(production, other));
  copy.entriesFor(production).push(original);
  assert.deepEqual(copy.entriesFor(production), [entry(production, first)]);
  assert.throws(
    () => copy.validateReceipt(production, production, [other]),
    /Unreviewed receipt name/
  );
});

test('requires literal source scope and canonical segments', () => {
  for (const runtime of ['worker', 'WORKERS', 'workers/ci']) {
    const rows = [entry({ ...production, runtime }, first)];
    assert.throws(() => createManifest(rows), /Invalid runtime/);
  }
  for (const environment of ['prod', 'preview', 'Production', 'staging\n']) {
    assert.throws(
      () => createManifest([entry({ ...production, environment }, first)]),
      /Invalid environment/
    );
  }
  for (const service of [
    'Fixture',
    'fixture/../other',
    '-fixture',
    'fixture%2fother',
    'fixture\n',
  ]) {
    assert.throws(
      () => createManifest([entry({ ...production, service }, first)]),
      /Invalid service slug/
    );
  }
  for (const source of ['fixture_alpha', 'FIXTURE/ALPHA', 'FIXTURE\n', 'FIXTURE%2FALPHA']) {
    assert.throws(() => createManifest([entry(production, source)]), /Invalid source name/);
  }
});

test('refuses an alternate destination even for a reviewed source', () => {
  for (const destination of [
    '/workloads/fixture-worker/FIXTURE_ALPHA',
    '/migration-temp/production/workers/fixture-worker/FIXTURE_ALPHA',
    '/migration-temp/vercel/fixture-worker/FIXTURE_ALPHA',
    '/migration-temp/workers/other-worker/FIXTURE_ALPHA',
    '/migration-temp/workers/fixture-worker/FIXTURE_BETA',
    '/migration-temp/workers/fixture-worker/../fixture-worker/FIXTURE_ALPHA',
    '/migration-temp/workers/fixture-worker//FIXTURE_ALPHA',
  ]) {
    assert.throws(
      () => createManifest([{ ...reviewedEntries[0], destination }]),
      /Invalid migration destination/
    );
  }
});

test('requires the reviewed Vercel target segment in every destination', () => {
  const productionEntry = entry(vercel, first);
  const stagingScope = { ...vercel, environment: 'staging' };
  const stagingEntry = entry(stagingScope, first);
  const copy = createManifest([productionEntry, stagingEntry]);
  assert.equal(
    copy.entriesFor(vercel)[0].destination,
    '/migration-temp/vercel/fixture-web/production/FIXTURE_ALPHA'
  );
  assert.equal(
    copy.entriesFor(stagingScope)[0].destination,
    '/migration-temp/vercel/fixture-web/staging/FIXTURE_ALPHA'
  );
  for (const destination of [
    stagingEntry.destination,
    '/migration-temp/vercel/fixture-web/FIXTURE_ALPHA',
    '/migration-temp/vercel/fixture-web/preview/FIXTURE_ALPHA',
  ]) {
    assert.throws(
      () => createManifest([{ ...productionEntry, destination }]),
      /Invalid migration destination/
    );
  }
});

test('refuses duplicate full destinations within one environment', () => {
  assert.throws(
    () => createManifest([reviewedEntries[0], reviewedEntries[2], { ...reviewedEntries[0] }]),
    /Duplicate migration destination/
  );
});

test('refuses exporter and platform credential binding names regardless of runtime', () => {
  for (const scope of [production, vercel, ci]) {
    for (const source of [
      'BATCH_COPY_WRITER_TOKEN',
      'BATCH_COPY_ACTIVATION_SECRET',
      'M65_INFISICAL_ACCESS_TOKEN',
      'INFISICAL_CLIENT_SECRET',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'VERCEL_OIDC_TOKEN',
      'VERCEL_TOKEN_APP',
      'CLOUDFLARE_API_TOKEN',
      'CF_API_TOKEN',
      'CF_VERSION_METADATA',
      'CRON_SECRET',
      'MIGRATION_EXPORT_TOKEN',
      'GITHUB_TOKEN',
      'GH_TOKEN',
    ]) {
      assert.throws(() => createManifest([entry(scope, source)]), /Reserved source name/);
    }
  }
});

test('refuses manifest entries with extra, hidden or accessor fields', () => {
  const hiddenValue = { ...reviewedEntries[0] };
  Object.defineProperty(hiddenValue, 'value', { value: 'fixture' });
  const accessor = {
    ...reviewedEntries[0],
    get source() {
      assert.fail('must not read an accessor');
    },
  };
  for (const row of [{ ...reviewedEntries[0], value: 'fixture' }, hiddenValue, accessor]) {
    assert.throws(() => createManifest([row]), /Invalid manifest entry fields/);
  }
});

test('accepts a names-only receipt only when all reviewed names are present exactly once', () => {
  assert.deepEqual(manifest.validateReceipt(production, { ...production }, [second, first]), [
    first,
    second,
  ]);
  for (const names of [[first], [first, second, other]]) {
    assert.throws(
      () => manifest.validateReceipt(production, production, names),
      /Incomplete or excessive receipt names/
    );
  }
  assert.throws(
    () => manifest.validateReceipt(production, production, [first, first]),
    /Duplicate receipt name/
  );
});

test('refuses unreviewed names and path substitutes even when the count matches', () => {
  for (const substitute of [other, 'FIXTURE_UNKNOWN', reviewedEntries[1].destination]) {
    assert.throws(
      () => manifest.validateReceipt(production, production, [first, substitute]),
      /Unreviewed receipt name/
    );
  }
});

test('refuses a different scope even when its reviewed names match', () => {
  assert.deepEqual(manifest.validateReceipt(staging, staging, [first, second]), [first, second]);
  for (const [expected, observed] of [
    [production, staging],
    [staging, production],
    [production, { ...production, service: 'other-worker' }],
    [production, { ...production, runtime: 'vercel' }],
  ]) {
    assert.throws(
      () => manifest.validateReceipt(expected, observed, [first, second]),
      /Receipt scope mismatch/
    );
  }
});

test('refuses receipt records, nested fields, array metadata and holes', () => {
  const withExtraField = Object.assign([first, second], { value: 'fixture' });
  const withHole = [first];
  withHole.length = 2;
  for (const names of [
    { names: [first, second], value: 'fixture' },
    { ...production, names: [first, second] },
    withExtraField,
    withHole,
    [],
  ]) {
    assert.throws(
      () => manifest.validateReceipt(production, production, names),
      /Invalid receipt names/
    );
  }
  for (const row of [
    { source: second, value: 'fixture' },
    { source: second, status: 'copied' },
    { source: second, digest: 'fixture' },
  ]) {
    assert.throws(
      () => manifest.validateReceipt(production, production, [first, row]),
      /Unreviewed receipt name/
    );
  }
});
