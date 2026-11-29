import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EXPORT_CRONS,
  RECEIPT_MARKER,
  ROWS_PER_TICK,
  exportCron,
  isWorkerExportSchedule,
  runWorkerExporter,
} from './worker-exporter.mjs';

const NOW = Date.now();
const EXPIRES = NOW + 3_600_000;
const tick = (scheduledTime = NOW, service = 'demo') => ({
  cron: exportCron(service),
  scheduledTime,
});

// Confirmed rows are remembered per isolate (this test process) by batch, folder and name, so
// each test uses its own batch id.
let batches = 0;
const nextBatch = () => `step1-t${++batches}`;

function armedEnv(service, folder, names, extra = {}, manifest = {}) {
  return {
    MIGRATION_EXPORT_MANIFEST: JSON.stringify({
      service,
      batchId: nextBatch(),
      folder,
      names,
      expiresAt: EXPIRES,
      ...manifest,
    }),
    MIGRATION_EXPORT_TOKEN: 'writer-token',
    ...extra,
  };
}

const batchOf = env => JSON.parse(env.MIGRATION_EXPORT_MANIFEST).batchId;

/** Infisical stand-in: `stored` maps "<path>/<name>" to a value. */
function infisical(stored = {}) {
  const writes = [];
  async function fetchImpl(url, init) {
    const { pathname, searchParams } = new URL(url);
    const name = decodeURIComponent(pathname.split('/').at(-1));
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      const key = `${body.secretPath}/${name}`;
      writes.push(key);
      if (Object.hasOwn(stored, key)) return Response.json({ message: 'exists' }, { status: 400 });
      stored[key] = body.secretValue;
      return Response.json({ secret: { secretKey: name, version: 1 } });
    }
    const key = `${searchParams.get('secretPath')}/${name}`;
    if (!Object.hasOwn(stored, key)) return Response.json({}, { status: 404 });
    return Response.json({ secret: { secretKey: name, secretValue: stored[key] } });
  }
  return { fetchImpl, stored, writes };
}

function quiet(run) {
  const original = console.log;
  const lines = [];
  console.log = line => lines.push(line);
  return run()
    .finally(() => {
      console.log = original;
    })
    .then(result => ({ result, lines }));
}

test('ignores every other cron and stays inert without both export bindings', async () => {
  assert.equal(isWorkerExportSchedule({ cron: '* * * * *' }), false);
  const other = await quiet(() =>
    runWorkerExporter({ cron: '* * * * *', scheduledTime: NOW }, {}, 'demo')
  );
  assert.equal(other.result.outcome, 'wrong_schedule');
  const fake = infisical();
  const env = armedEnv('demo', 'workers/demo', ['A'], { A: 'v' });
  const { MIGRATION_EXPORT_TOKEN: _token, ...manifestOnly } = env;
  const { MIGRATION_EXPORT_MANIFEST: _manifest, ...tokenOnly } = env;
  for (const partial of [{ API_KEY: 'v' }, manifestOnly, tokenOnly]) {
    const { result } = await quiet(() =>
      runWorkerExporter(tick(), partial, 'demo', fake.fetchImpl)
    );
    assert.equal(result.outcome, 'unarmed');
  }
  assert.equal(fake.writes.length, 0);
});

test('copies every manifest secret_text name and logs a names-only receipt', async () => {
  const fake = infisical({
    '/migration-temp/workers/demo/OLD': 'same',
    '/migration-temp/workers/demo/DIFF': 'theirs',
  });
  const env = armedEnv('demo', 'workers/demo', ['API_KEY', 'OLD', 'DIFF', 'GONE'], {
    API_KEY: 'value-1',
    OLD: 'same',
    DIFF: 'ours',
  });
  const { result, lines } = await quiet(() =>
    runWorkerExporter(tick(), env, 'demo', fake.fetchImpl)
  );
  assert.deepEqual(result, {
    receipt: RECEIPT_MARKER,
    service: 'demo',
    outcome: 'exported',
    batchId: batchOf(env),
    rows: { API_KEY: 'created_equal', OLD: 'exists_equal', DIFF: 'exists_differs', GONE: 'failed' },
  });
  assert.equal(fake.stored['/migration-temp/workers/demo/API_KEY'], 'value-1');
  assert.equal(fake.stored['/migration-temp/workers/demo/DIFF'], 'theirs');
  assert.equal(lines.length, 1);
  for (const value of ['value-1', 'same', 'ours', 'theirs', 'writer-token']) {
    assert.ok(!lines[0].includes(value));
  }
});

test('a later tick skips rows this isolate confirmed and repeats their outcome', async () => {
  const fake = infisical();
  const env = armedEnv('demo', 'workers/demo', ['API_KEY', 'GONE'], { API_KEY: 'value-1' });
  await quiet(() => runWorkerExporter(tick(), env, 'demo', fake.fetchImpl));
  // GONE has no binding: it fails without a request.
  assert.deepEqual(fake.writes, ['/migration-temp/workers/demo/API_KEY']);
  const again = await quiet(() => runWorkerExporter(tick(), env, 'demo', fake.fetchImpl));
  // API_KEY is not written again; GONE, never equal, is retried.
  assert.deepEqual(again.result.rows, { API_KEY: 'created_equal', GONE: 'failed' });
  assert.deepEqual(fake.writes, ['/migration-temp/workers/demo/API_KEY']);

  // A fresh isolate (another batch here) reads the existing copy back instead.
  const fresh = armedEnv('demo', 'workers/demo', ['API_KEY'], { API_KEY: 'value-1' });
  const other = await quiet(() => runWorkerExporter(tick(), fresh, 'demo', fake.fetchImpl));
  assert.deepEqual(other.result.rows, { API_KEY: 'exists_equal' });
});

test(`each tick handles at most ${ROWS_PER_TICK} rows, round robin over ticks`, async () => {
  assert.equal(ROWS_PER_TICK, 40);
  const names = Array.from({ length: 65 }, (_, i) => `NAME_${String(i).padStart(2, '0')}`);
  const values = Object.fromEntries(names.map(name => [name, `v-${name}`]));
  const slot = 5 * 60_000;
  const first = Math.ceil(NOW / slot) * slot - 2 * slot;

  // Fresh isolates (a new batch each time): consecutive ticks cover every name in two ticks.
  const seen = new Set();
  for (const scheduled of [first, first + slot]) {
    const fake = infisical();
    const env = armedEnv('demo', 'workers/demo', names, values);
    const { result } = await quiet(() =>
      runWorkerExporter(tick(scheduled), env, 'demo', fake.fetchImpl)
    );
    const handled = Object.keys(result.rows);
    assert.equal(handled.length, ROWS_PER_TICK);
    assert.equal(fake.writes.length, ROWS_PER_TICK);
    for (const name of handled) seen.add(name);
  }
  assert.equal(seen.size, names.length);

  // One isolate: the second tick handles only the 25 rows the first one did not confirm.
  const fake = infisical();
  const env = armedEnv('demo', 'workers/demo', names, values);
  await quiet(() => runWorkerExporter(tick(first), env, 'demo', fake.fetchImpl));
  const second = await quiet(() =>
    runWorkerExporter(tick(first + slot), env, 'demo', fake.fetchImpl)
  );
  assert.equal(fake.writes.length, names.length);
  assert.equal(Object.keys(second.result.rows).length, names.length);
  assert.ok(Object.values(second.result.rows).every(outcome => outcome === 'created_equal'));
});

test('refuses a manifest for another Worker or folder, bad names or extra keys', async () => {
  const cases = [
    armedEnv('other', 'workers/other', ['A'], { A: 'v' }),
    armedEnv('demo', 'workers/other', ['A'], { A: 'v' }),
    armedEnv('demo', 'workers/demo', ['MIGRATION_EXPORT_TOKEN']),
    armedEnv('demo', 'workers/demo', ['MIGRATION_EXPORT_MANIFEST']),
    armedEnv('demo', 'workers/demo', ['A', 'A'], { A: 'v' }),
    armedEnv('demo', 'workers/demo', [], {}),
    armedEnv('demo', 'workers/demo', ['A'], { A: 'v' }, { batchId: 'Bad_Batch' }),
    armedEnv('demo', 'workers/demo', ['A'], { A: 'v' }, { expiresAt: '1' }),
    armedEnv('demo', 'workers/demo', ['A'], { A: 'v' }, { notBefore: 1 }),
    { ...armedEnv('demo', 'workers/demo', ['A']), MIGRATION_EXPORT_MANIFEST: '{ not json' },
  ];
  for (const env of cases) {
    const fake = infisical();
    const { result } = await quiet(() => runWorkerExporter(tick(), env, 'demo', fake.fetchImpl));
    assert.equal(result.outcome, 'invalid_manifest');
    assert.equal(fake.writes.length, 0);
  }
});

test('the window ends at expiresAt and never spans more than three hours', async () => {
  const fake = infisical();
  const late = armedEnv('demo', 'workers/demo', ['A'], { A: 'v' });
  const after = await quiet(() => runWorkerExporter(tick(EXPIRES), late, 'demo', fake.fetchImpl));
  assert.equal(after.result.outcome, 'outside_window');
  const ended = armedEnv('demo', 'workers/demo', ['A'], { A: 'v' }, { expiresAt: NOW - 1 });
  const past = await quiet(() =>
    runWorkerExporter(tick(NOW - 60_000), ended, 'demo', fake.fetchImpl)
  );
  assert.equal(past.result.outcome, 'outside_window');
  const long = armedEnv(
    'demo',
    'workers/demo',
    ['A'],
    { A: 'v' },
    {
      expiresAt: NOW + 3 * 3_600_000 + 60_000,
    }
  );
  const tooLong = await quiet(() => runWorkerExporter(tick(), long, 'demo', fake.fetchImpl));
  assert.equal(tooLong.result.outcome, 'outside_window');
  assert.equal(fake.writes.length, 0);

  // The window starts whenever the Worker was armed: only expiresAt bounds it.
  const fresh = armedEnv(
    'demo',
    'workers/demo',
    ['A'],
    { A: 'v' },
    {
      expiresAt: NOW + 3 * 3_600_000 - 60_000,
    }
  );
  const open = await quiet(() => runWorkerExporter(tick(), fresh, 'demo', fake.fetchImpl));
  assert.deepEqual(open.result.rows, { A: 'created_equal' });
});

test('a binding that is not a string fails that row only', async () => {
  const fake = infisical();
  const env = armedEnv('demo', 'workers/demo', ['OBJ', 'GOOD'], {
    OBJ: { get: async () => 'not a secret_text binding' },
    GOOD: 'ok-value',
  });
  const { result } = await quiet(() => runWorkerExporter(tick(), env, 'demo', fake.fetchImpl));
  assert.deepEqual(result.rows, { OBJ: 'failed', GOOD: 'created_equal' });
});

test('every script has one stable export cron, every 5 minutes all hour', () => {
  assert.deepEqual(EXPORT_CRONS, [
    '0-59/5 * * * *',
    '1-59/5 * * * *',
    '2-59/5 * * * *',
    '3-59/5 * * * *',
    '4-59/5 * * * *',
  ]);
  assert.equal(exportCron('kilo-mcp'), exportCron('kilo-mcp'));
  const offsets = new Set(
    [
      'kilo-mcp',
      'kilo-chat',
      'auto-routing',
      'session-sync',
      'git-token-service',
      'cloud-agent-next',
    ].map(exportCron)
  );
  assert.ok(offsets.size > 1, 'scripts spread over several minute offsets');
  for (const cron of EXPORT_CRONS) assert.ok(isWorkerExportSchedule({ cron }));
});

test("another script's export cron does not run this Worker's export", async () => {
  const other = EXPORT_CRONS.find(cron => cron !== exportCron('demo'));
  const env = armedEnv('demo', 'workers/demo', ['A'], { A: 'v' });
  const { result } = await quiet(() =>
    runWorkerExporter({ cron: other, scheduledTime: NOW }, env, 'demo', infisical().fetchImpl)
  );
  assert.equal(result.outcome, 'wrong_schedule');
});

test('no request starts after the window closes, retries included', async () => {
  const realNow = Date.now;
  let now = NOW;
  Date.now = () => now;
  try {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push(init.method);
      // The window closes while the first create is in flight, and its reply is a 503.
      now = EXPIRES;
      return new Response('', { status: 503 });
    };
    const env = armedEnv('demo', 'workers/demo', ['A', 'B'], { A: 'a-value', B: 'b-value' });
    const { result } = await quiet(() => runWorkerExporter(tick(), env, 'demo', fetchImpl));
    assert.deepEqual(result.rows, { A: 'failed', B: 'failed' });
    assert.deepEqual(calls, ['POST']);
  } finally {
    Date.now = realNow;
  }
});
