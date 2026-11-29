import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseExportNames,
  receiptLines,
  runVercelProductionExport,
  secretFolder,
  summarizeReceipts,
} from './vercel-production-export.mjs';
import { fakeInfisical } from './vercel-export-fakes.mjs';

const PROJECT = 'kilocode-app';
const FOLDER = secretFolder(PROJECT);
const TOKEN = 'fixture-writer-token';

// A build environment as a Vercel export deployment presents it: the listed names, plus names the
// workflow did not list (a platform variable, a builder variable) that must never be a source.
const ENV = {
  DATABASE_URL: 'fixture-database-url-value',
  STRIPE_SECRET_KEY: 'fixture-stripe-secret-value',
  VERCEL_GIT_COMMIT_SHA: 'fixture-sha',
  UNLISTED_NAME: 'fixture-unlisted-value',
};

// The shapes the finish step parses, restated here so the producer and the parser cannot drift.
const RECEIPT_LINE =
  /^\[vercel-export\] receipt \S{1,128} (created_equal|exists_equal|exists_differs|failed)( reason=[a-z_]+)?$/;
const SUMMARY_LINE =
  /^\[vercel-export\] summary complete=(true|false) counts=names:\d+ created_equal:\d+ exists_equal:\d+ exists_differs:\d+ failed:\d+$/;

function secretRequests(infisical) {
  return infisical.requests.filter(request => request.route === 'secret');
}

function outcomes(result) {
  return result.receipts.map(receipt => [receipt.name, receipt.outcome]);
}

function run({ infisical, names, sharedNames, env = ENV, now, deadlineAt } = {}) {
  const fixture = infisical ?? fakeInfisical();
  return runVercelProductionExport({
    project: PROJECT,
    names,
    sharedNames,
    env,
    accessToken: TOKEN,
    fetchImpl: fixture.fetchImpl,
    ...(now === undefined ? {} : { now }),
    ...(deadlineAt === undefined ? {} : { deadlineAt }),
  }).then(result => ({ result, fixture }));
}

test('the name list is comma-separated, sorted, deduplicated, and empty is empty', () => {
  assert.deepEqual(parseExportNames('B_NAME,A_NAME,B_NAME'), ['A_NAME', 'B_NAME']);
  assert.deepEqual(parseExportNames(''), []);
  assert.deepEqual(parseExportNames(undefined), []);
});

test('the destination folder is the authoritative one for the project', () => {
  assert.equal(FOLDER, '/migration-temp/vercel/kilocode-app/production');
});

test('a run copies exactly the listed names, never another name of the build', async () => {
  const { result, fixture } = await run({ names: ['DATABASE_URL', 'STRIPE_SECRET_KEY'] });

  assert.equal(result.folders, 'created');
  assert.deepEqual(outcomes(result), [
    ['DATABASE_URL', 'created_equal'],
    ['STRIPE_SECRET_KEY', 'created_equal'],
  ]);
  assert.deepEqual([...fixture.store.keys()].sort(), [
    `${FOLDER}/DATABASE_URL`,
    `${FOLDER}/STRIPE_SECRET_KEY`,
  ]);
  const written = secretRequests(fixture)
    .filter(request => request.method === 'POST')
    .map(request => request.name);
  assert.deepEqual(written.sort(), ['DATABASE_URL', 'STRIPE_SECRET_KEY']);
});

test('a shared name is reported as shared and copied once', async () => {
  const { result } = await run({
    names: ['DATABASE_URL', 'SHARED_KEY'],
    sharedNames: ['SHARED_KEY'],
    env: { ...ENV, SHARED_KEY: 'fixture-shared-value' },
  });

  const shared = result.receipts.find(receipt => receipt.name === 'SHARED_KEY');
  assert.equal(shared.outcome, 'created_equal');
  assert.equal(shared.origin, 'shared');
  assert.equal(result.receipts.find(receipt => receipt.name === 'DATABASE_URL').origin, undefined);
  assert.ok(
    receiptLines(result.receipts).includes(
      '[vercel-export] receipt SHARED_KEY created_equal origin=shared'
    )
  );
});

test('a deadline that has already passed creates no folder and copies nothing', async () => {
  const fixture = fakeInfisical();
  const { result } = await run({
    infisical: fixture,
    names: ['DATABASE_URL', 'STRIPE_SECRET_KEY'],
    deadlineAt: 1,
    now: () => 2,
  });

  assert.equal(result.folders, 'skipped');
  assert.deepEqual(outcomes(result), [
    ['DATABASE_URL', 'failed'],
    ['STRIPE_SECRET_KEY', 'failed'],
  ]);
  for (const receipt of result.receipts) assert.equal(receipt.reason, 'deadline');
  assert.deepEqual(fixture.requests, []);
});

test('a listed name the build environment does not carry fails, it is never skipped', async () => {
  // The list arrives sorted from the build step; the order of the receipts follows it.
  const { result, fixture } = await run({ names: ['DATABASE_URL', 'MISSING_ONE'] });

  assert.deepEqual(outcomes(result), [
    ['DATABASE_URL', 'created_equal'],
    ['MISSING_ONE', 'failed'],
  ]);
  assert.equal(
    result.receipts.find(receipt => receipt.name === 'MISSING_ONE').reason,
    'missing_source'
  );
  assert.ok(!secretRequests(fixture).some(request => request.name === 'MISSING_ONE'));
});

test('a listed name no destination key can hold fails without a request', async () => {
  const { result, fixture } = await run({ names: ['9LEADING', 'A B', 'lower-case'] });

  assert.deepEqual(outcomes(result), [
    ['9LEADING', 'failed'],
    ['A B', 'failed'],
    ['lower-case', 'failed'],
  ]);
  for (const receipt of result.receipts) assert.equal(receipt.reason, 'unsupported_name');
  assert.deepEqual(secretRequests(fixture), []);
});

test('the deadline fails every remaining name without a request', async () => {
  const names = ['NAME_A', 'NAME_B', 'NAME_C'];
  const env = Object.fromEntries(names.map(name => [name, `fixture-${name}`]));
  let clock = 0;
  const { result, fixture } = await run({
    names,
    env,
    // One millisecond per read: the first name runs, the rest reach the deadline.
    now: () => (clock += 1),
    deadlineAt: 3,
  });

  assert.deepEqual(outcomes(result), [
    ['NAME_A', 'created_equal'],
    ['NAME_B', 'failed'],
    ['NAME_C', 'failed'],
  ]);
  for (const receipt of result.receipts.slice(1)) assert.equal(receipt.reason, 'deadline');
  const written = secretRequests(fixture).filter(request => request.method === 'POST');
  assert.deepEqual(
    written.map(request => request.name),
    ['NAME_A']
  );
});

test('a folder that cannot be created fails every listed name without writing a secret', async () => {
  const fixture = fakeInfisical({ folderStatus: () => 500 });
  const { result } = await run({
    infisical: fixture,
    names: ['DATABASE_URL', 'STRIPE_SECRET_KEY'],
  });

  assert.deepEqual(outcomes(result), [
    ['DATABASE_URL', 'failed'],
    ['STRIPE_SECRET_KEY', 'failed'],
  ]);
  for (const receipt of result.receipts) assert.equal(receipt.reason, 'folder_unavailable');
  assert.deepEqual(secretRequests(fixture), []);
});

test('an equal copy already at the destination is reported and never rewritten', async () => {
  const fixture = fakeInfisical({ initial: { [`${FOLDER}/DATABASE_URL`]: ENV.DATABASE_URL } });
  const { result } = await run({ infisical: fixture, names: ['DATABASE_URL'] });

  assert.deepEqual(outcomes(result), [['DATABASE_URL', 'exists_equal']]);
  // Create-only: the writer may ask to create, but it never updates or replaces a value.
  assert.ok(
    !secretRequests(fixture).some(request => request.method !== 'GET' && request.method !== 'POST')
  );
  assert.equal(fixture.store.get(`${FOLDER}/DATABASE_URL`), ENV.DATABASE_URL);
});

test('a different copy already at the destination is an unequal outcome, never an overwrite', async () => {
  const fixture = fakeInfisical({ initial: { [`${FOLDER}/DATABASE_URL`]: 'fixture-different' } });
  const { result } = await run({ infisical: fixture, names: ['DATABASE_URL'] });

  assert.deepEqual(outcomes(result), [['DATABASE_URL', 'exists_differs']]);
  assert.equal(fixture.store.get(`${FOLDER}/DATABASE_URL`), 'fixture-different');
});

test('a value the writer refuses stays failed with a reason and is never altered', async () => {
  const env = {
    TRIMMED: ' fixture-padded ',
    REFERENCE: '${fixture-reference}',
    EMPTY: '',
  };
  const { result, fixture } = await run({ names: ['EMPTY', 'REFERENCE', 'TRIMMED'], env });

  assert.deepEqual(outcomes(result), [
    ['EMPTY', 'failed'],
    ['REFERENCE', 'failed'],
    ['TRIMMED', 'failed'],
  ]);
  for (const receipt of result.receipts) assert.equal(receipt.reason, 'writer');
  assert.deepEqual(secretRequests(fixture), []);
  assert.equal(fixture.store.size, 0);
});

test('every failure carries one of the reason codes the finish step can see', async () => {
  const { result } = await run({ names: ['MISSING_ONE', 'lower-case'].sort() });
  const reasons = new Set([
    'missing_source',
    'unsupported_name',
    'folder_unavailable',
    'writer',
    'deadline',
  ]);
  for (const receipt of result.receipts) assert.ok(reasons.has(receipt.reason));
});

test('a complete run prints one receipt per name and exactly one strict summary', async () => {
  const { result } = await run({ names: ['DATABASE_URL', 'STRIPE_SECRET_KEY'] });
  const lines = receiptLines(result.receipts);

  assert.equal(lines.length, 3);
  for (const line of lines.slice(0, -1)) assert.match(line, RECEIPT_LINE);
  assert.match(lines.at(-1), SUMMARY_LINE);
  assert.equal(
    lines.at(-1),
    '[vercel-export] summary complete=true counts=names:2 created_equal:2 exists_equal:0 exists_differs:0 failed:0'
  );
  assert.deepEqual(summarizeReceipts(result.receipts), {
    names: 2,
    counts: { created_equal: 2, exists_equal: 0, exists_differs: 0, failed: 0 },
    complete: true,
  });
});

test('an unequal or failed copy is never complete, and every line stays names-only', async () => {
  const fixture = fakeInfisical({ initial: { [`${FOLDER}/DATABASE_URL`]: 'fixture-different' } });
  const { result } = await run({
    infisical: fixture,
    names: ['DATABASE_URL', 'MISSING_ONE', 'STRIPE_SECRET_KEY'],
  });
  const lines = receiptLines(result.receipts);
  const summary = summarizeReceipts(result.receipts);

  assert.equal(summary.complete, false);
  assert.equal(
    lines.at(-1),
    '[vercel-export] summary complete=false counts=names:3 created_equal:1 exists_equal:0 exists_differs:1 failed:1'
  );
  assert.match(
    lines.find(line => line.includes('MISSING_ONE')),
    /failed reason=missing_source$/
  );
  for (const line of lines)
    assert.doesNotMatch(line, /fixture-stripe|fixture-database|fixture-different/);
});
