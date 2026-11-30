import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { eventText, exporterLines, verifyReceipts } from './vercel-export-receipts.mjs';

const CLI = fileURLToPath(new URL('./vercel-export-receipts.mjs', import.meta.url));
const RECEIPT = '[vercel-export] ';

function events(lines) {
  return lines.map(line => JSON.stringify({ created: 1, type: 'stdout', text: line })).join('\n');
}

function summary(complete, counts) {
  return (
    `${RECEIPT}summary complete=${complete} counts=names:${counts.names}` +
    ` created_equal:${counts.created_equal} exists_equal:${counts.exists_equal}` +
    ` exists_differs:${counts.exists_differs} failed:${counts.failed}`
  );
}

const CLEAN = { names: 2, created_equal: 2, exists_equal: 0, exists_differs: 0, failed: 0 };

test('an event stream yields its text whether it is JSON lines or plain text', () => {
  assert.equal(eventText(JSON.stringify({ text: 'one line' })), 'one line');
  assert.equal(eventText(JSON.stringify({ lines: ['a', 'b'] })), 'a\nb');
  assert.equal(eventText(JSON.stringify({ payload: { text: 'old shape' } })), 'old shape');
  assert.equal(eventText(JSON.stringify({ payload: 'string payload' })), 'string payload');
  assert.equal(eventText('plain log line'), 'plain log line');
  assert.equal(eventText(JSON.stringify({ type: 'state' })), '');
  assert.deepEqual(exporterLines(events(['noise', `${RECEIPT}receipt A created_equal`])), [
    'receipt A created_equal',
  ]);
});

test('a clean export verifies against its inventory', () => {
  const result = verifyReceipts({
    inventory: ['B_NAME', 'A_NAME'],
    sharedNames: [],
    events: events([
      'build starting',
      `${RECEIPT}receipt A_NAME created_equal`,
      `${RECEIPT}receipt B_NAME exists_equal`,
      summary('true', {
        names: 2,
        created_equal: 1,
        exists_equal: 1,
        exists_differs: 0,
        failed: 0,
      }),
    ]),
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.deepEqual(result.publish, [
    `${RECEIPT}receipt A_NAME created_equal`,
    `${RECEIPT}receipt B_NAME exists_equal`,
    summary('true', { names: 2, created_equal: 1, exists_equal: 1, exists_differs: 0, failed: 0 }),
  ]);
});

test('a repeated, extra or missing name fails, and only inventory names are published', () => {
  const cleanSummary = summary('true', CLEAN);

  const repeated = verifyReceipts({
    inventory: ['A_NAME', 'B_NAME'],
    events: events([
      `${RECEIPT}receipt A_NAME created_equal`,
      `${RECEIPT}receipt A_NAME created_equal`,
      cleanSummary,
    ]),
  });
  assert.equal(repeated.ok, false);
  assert.ok(repeated.errors.some(error => error.includes('repeats A_NAME')));
  assert.ok(repeated.errors.some(error => error.includes('no receipt for B_NAME')));

  const extra = verifyReceipts({
    inventory: ['A_NAME', 'B_NAME'],
    events: events([
      `${RECEIPT}receipt A_NAME created_equal`,
      `${RECEIPT}receipt B_NAME created_equal`,
      `${RECEIPT}receipt OUTSIDE_NAME created_equal`,
      cleanSummary,
    ]),
  });
  assert.equal(extra.ok, false);
  assert.ok(extra.errors.some(error => error.includes('outside the inventory')));
  // The foreign name never reaches a published line.
  assert.ok(!extra.publish.join('\n').includes('OUTSIDE_NAME'));

  const missing = verifyReceipts({
    inventory: ['A_NAME', 'B_NAME'],
    events: events([`${RECEIPT}receipt A_NAME created_equal`, mutableSummary()]),
  });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some(error => error.includes('no receipt for B_NAME')));
});

function mutableSummary() {
  return summary('false', {
    names: 1,
    created_equal: 1,
    exists_equal: 0,
    exists_differs: 0,
    failed: 0,
  });
}

test('counts are recomputed: a summary that disagrees fails even when it is self-consistent', () => {
  const lyingSummary = summary('true', CLEAN);
  const result = verifyReceipts({
    inventory: ['A_NAME', 'B_NAME'],
    events: events([
      `${RECEIPT}receipt A_NAME created_equal`,
      `${RECEIPT}receipt B_NAME failed reason=missing_source`,
      lyingSummary,
    ]),
  });

  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.includes('summary counts disagree')));
  assert.ok(result.errors.some(error => error.includes('summary completeness disagrees')));
  // The published summary is the recomputed one, never the build's claim.
  assert.equal(
    result.publish.at(-1),
    summary('false', { names: 2, created_equal: 1, exists_equal: 0, exists_differs: 0, failed: 1 })
  );
});

test('a shared receipt is accepted only for a shared name and republished as shared', () => {
  const accepted = verifyReceipts({
    inventory: ['A_NAME', 'SHARED_NAME'],
    sharedNames: ['SHARED_NAME'],
    events: events([
      `${RECEIPT}receipt A_NAME created_equal`,
      `${RECEIPT}receipt SHARED_NAME created_equal origin=shared`,
      summary('true', CLEAN),
    ]),
  });
  assert.deepEqual(accepted.errors, []);
  assert.deepEqual(
    accepted.publish[1],
    `${RECEIPT}receipt SHARED_NAME created_equal origin=shared`
  );

  const refused = verifyReceipts({
    inventory: ['A_NAME', 'SHARED_NAME'],
    sharedNames: [],
    events: events([
      `${RECEIPT}receipt A_NAME created_equal`,
      `${RECEIPT}receipt SHARED_NAME created_equal origin=shared`,
      summary('true', CLEAN),
    ]),
  });
  assert.equal(refused.ok, false);
  assert.ok(refused.errors.some(error => error.includes('not a shared name')));
});

test('a truthful incomplete summary still fails: a copy is only published when it is whole', () => {
  const result = verifyReceipts({
    inventory: ['A_NAME', 'B_NAME'],
    events: events([
      `${RECEIPT}receipt A_NAME created_equal`,
      `${RECEIPT}receipt B_NAME failed reason=writer`,
      summary('false', {
        names: 2,
        created_equal: 1,
        exists_equal: 0,
        exists_differs: 0,
        failed: 1,
      }),
    ]),
  });

  // The receipts and the summary agree with each other, and the copy is still not a success.
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, ['the copy is not complete']);
});

test('an unequal copy is never a success even with a truthful summary', () => {
  const result = verifyReceipts({
    inventory: ['A_NAME', 'B_NAME'],
    events: events([
      `${RECEIPT}receipt A_NAME created_equal`,
      `${RECEIPT}receipt B_NAME exists_differs`,
      summary('false', {
        names: 2,
        created_equal: 1,
        exists_equal: 0,
        exists_differs: 1,
        failed: 0,
      }),
    ]),
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, ['the copy is not complete']);
});

test('only the fixed reason codes are republished; anything else becomes other', () => {
  const result = verifyReceipts({
    inventory: ['A_NAME', 'B_NAME', 'C_NAME'],
    events: events([
      `${RECEIPT}receipt A_NAME failed reason=writer`,
      `${RECEIPT}receipt B_NAME failed reason=unexpected_code`,
      `${RECEIPT}receipt C_NAME created_equal`,
      summary('false', {
        names: 3,
        created_equal: 1,
        exists_equal: 0,
        exists_differs: 0,
        failed: 2,
      }),
    ]),
  });

  assert.deepEqual(result.publish.slice(0, 3), [
    `${RECEIPT}receipt A_NAME failed reason=writer`,
    `${RECEIPT}receipt B_NAME failed reason=other`,
    `${RECEIPT}receipt C_NAME created_equal`,
  ]);
});

test('an unexpected line, two summaries, or an empty inventory fails', () => {
  const unexpected = verifyReceipts({
    inventory: ['A_NAME'],
    events: events([
      `${RECEIPT}receipt A_NAME created_equal`,
      `${RECEIPT}something else`,
      summary('true', {
        names: 1,
        created_equal: 1,
        exists_equal: 0,
        exists_differs: 0,
        failed: 0,
      }),
    ]),
  });
  assert.equal(unexpected.ok, false);
  assert.ok(unexpected.errors.some(error => error.includes('neither a receipt nor a summary')));

  const twoSummaries = verifyReceipts({
    inventory: ['A_NAME'],
    events: events([
      `${RECEIPT}receipt A_NAME created_equal`,
      summary('true', {
        names: 1,
        created_equal: 1,
        exists_equal: 0,
        exists_differs: 0,
        failed: 0,
      }),
      summary('true', {
        names: 1,
        created_equal: 1,
        exists_equal: 0,
        exists_differs: 0,
        failed: 0,
      }),
    ]),
  });
  assert.equal(twoSummaries.ok, false);
  assert.ok(twoSummaries.errors.some(error => error.includes('exactly one summary')));

  assert.deepEqual(verifyReceipts({ inventory: [], events: '' }).ok, false);
});

test('the CLI publishes verified lines and fails on a mismatch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'receipts-'));
  const good = join(dir, 'good.ndjson');
  writeFileSync(
    good,
    events([
      `${RECEIPT}receipt A_NAME created_equal`,
      `${RECEIPT}receipt B_NAME created_equal`,
      summary('true', CLEAN),
    ])
  );
  const run = spawnSync(process.execPath, [CLI, good, 'B_NAME,A_NAME', ''], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trimEnd().split('\n'), [
    `${RECEIPT}receipt A_NAME created_equal`,
    `${RECEIPT}receipt B_NAME created_equal`,
    summary('true', CLEAN),
  ]);

  const refused = spawnSync(process.execPath, [CLI, good, 'A_NAME,OTHER'], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /no receipt for OTHER/);

  const missing = spawnSync(process.execPath, [CLI, join(dir, 'absent.ndjson'), 'A_NAME'], {
    encoding: 'utf8',
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /could not be read/);
});
