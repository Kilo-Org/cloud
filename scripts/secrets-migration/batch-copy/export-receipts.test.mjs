import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { judgeReceipt, jsonObjectSplitter, receiptOf, waitForReceipt } from './export-receipts.mjs';
import { RECEIPT_MARKER, exportCron } from './worker-exporter.mjs';

const receipt = (rows, overrides = {}) => ({
  receipt: RECEIPT_MARKER,
  service: 'demo',
  outcome: 'exported',
  batchId: 'step1-a',
  rows,
  ...overrides,
});

const tailEvent = (message, cron = exportCron('demo')) =>
  JSON.stringify(
    {
      outcome: 'ok',
      scriptName: 'demo',
      event: { cron, scheduledTime: 1 },
      logs: [{ level: 'log', message: [message], timestamp: 1 }],
    },
    null,
    2
  );

test('splits pretty-printed JSON objects across chunk boundaries and braces in strings', () => {
  const split = jsonObjectSplitter();
  const first = tailEvent('a } tricky { "quoted" \\" string');
  const second = tailEvent('second');
  const stream = `${first}\n${second}\n`;
  const out = [];
  for (let i = 0; i < stream.length; i += 7) out.push(...split(stream.slice(i, i + 7)));
  assert.deepEqual(out, [first, second]);
});

test('finds only the export receipt of the named service on the export cron', () => {
  const ours = JSON.stringify(receipt({ A: 'created_equal' }));
  assert.deepEqual(receiptOf(tailEvent(ours), 'demo'), receipt({ A: 'created_equal' }));
  assert.equal(receiptOf(tailEvent(ours), 'other'), undefined);
  assert.equal(receiptOf(tailEvent(ours, '* * * * *'), 'demo'), undefined);
  assert.equal(receiptOf(tailEvent('user log mentioning nothing'), 'demo'), undefined);
  assert.equal(receiptOf('{ not json', 'demo'), undefined);
});

test('judges every listed name; unknown outcomes and unlisted names fail', () => {
  const names = ['A', 'B', 'C'];
  assert.deepEqual(
    judgeReceipt(receipt({ A: 'created_equal', B: 'exists_equal', C: 'exists_equal' }), {
      batchId: 'step1-a',
      names,
    }),
    { final: true, ok: true, counts: { created_equal: 1, exists_equal: 2 }, problems: [] }
  );
  const bad = judgeReceipt(
    receipt({ A: 'exists_differs', B: 'leaked value?', EXTRA: 'created_equal' }),
    { batchId: 'step1-a', names }
  );
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.problems, [
    { name: 'A', outcome: 'exists_differs' },
    { name: 'B', outcome: 'failed' },
    { name: 'C', outcome: 'missing' },
    { name: 'EXTRA', outcome: 'unlisted' },
  ]);
  assert.deepEqual(
    judgeReceipt(receipt({}, { outcome: 'unarmed' }), { batchId: 'step1-a', names }),
    {
      final: false,
      outcome: 'unarmed',
    }
  );
  assert.equal(
    judgeReceipt(receipt({ A: 'created_equal' }, { batchId: 'older' }), {
      batchId: 'step1-a',
      names,
    }).final,
    false
  );
});

function fakeTail(events) {
  const spawned = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => child.emit('exit');
    spawned.push({ command, args, options });
    setImmediate(() => {
      for (const event of events) child.stdout.write(event);
    });
    return child;
  };
  return { spawnImpl, spawned };
}

test('a partial tick does not end the wait; a later complete tick passes', async () => {
  const lines = [];
  const tail = fakeTail([
    tailEvent(JSON.stringify(receipt({}, { outcome: 'unarmed' }))),
    tailEvent('production request log with a secret-looking value'),
    tailEvent(JSON.stringify(receipt({ A: 'created_equal', B: 'failed' }))),
    tailEvent(JSON.stringify(receipt({ A: 'exists_equal', B: 'created_equal' }))),
  ]);
  const ok = await waitForReceipt({
    wrangler: '/bin/wrangler',
    service: 'demo',
    batchId: 'step1-a',
    names: ['A', 'B'],
    excluded: [{ name: 'MIGRATION_EXPORT_TOKEN', reason: 'copy_machinery' }],
    timeoutMs: 5_000,
    spawnImpl: tail.spawnImpl,
    log: line => lines.push(line),
  });
  assert.equal(ok, true);
  assert.deepEqual(tail.spawned[0].args, [
    'tail',
    'demo',
    '--format',
    'json',
    '--search',
    RECEIPT_MARKER,
  ]);
  assert.deepEqual(tail.spawned[0].options.stdio, ['ignore', 'pipe', 'ignore']);
  assert.deepEqual(lines, [
    'demo: tick outcome unarmed; waiting for the next tick',
    'demo: partial tick; waiting for the next tick: created_equal=1 failed=1 excluded=1',
    '  B\tfailed',
    'demo: ok exists_equal=1 created_equal=1 excluded=1',
    '  MIGRATION_EXPORT_TOKEN\texcluded (copy_machinery)',
  ]);
  assert.ok(lines.every(line => !line.includes('secret-looking')));
});

test('only partial ticks until the deadline fail, naming what needs another route', async () => {
  const lines = [];
  const tail = fakeTail([tailEvent(JSON.stringify(receipt({ A: 'exists_differs' })))]);
  const ok = await waitForReceipt({
    wrangler: 'w',
    service: 'demo',
    batchId: 'step1-a',
    names: ['A'],
    timeoutMs: 50,
    spawnImpl: tail.spawnImpl,
    log: line => lines.push(line),
  });
  assert.equal(ok, false);
  assert.deepEqual(lines.slice(-3), [
    'demo: no complete receipt for batch step1-a before the deadline',
    'demo: last tick FAILED exists_differs=1 excluded=0',
    '  A\texists_differs',
  ]);
});

test('resolves true on a complete receipt and false on timeout', async () => {
  const lines = [];
  const complete = fakeTail([tailEvent(JSON.stringify(receipt({ A: 'exists_equal' })))]);
  assert.equal(
    await waitForReceipt({
      wrangler: 'w',
      service: 'demo',
      batchId: 'step1-a',
      names: ['A'],
      timeoutMs: 5_000,
      showNames: true,
      spawnImpl: complete.spawnImpl,
      log: line => lines.push(line),
    }),
    true
  );
  assert.deepEqual(lines, ['demo: ok exists_equal=1 excluded=0', '  A\texists_equal']);

  const silent = fakeTail([]);
  assert.equal(
    await waitForReceipt({
      wrangler: 'w',
      service: 'demo',
      batchId: 'step1-a',
      names: ['A'],
      timeoutMs: 20,
      spawnImpl: silent.spawnImpl,
      log: () => {},
    }),
    false
  );
});
