import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EXPORT_CRONS,
  RECEIPT_MARKER,
  STORE_EXPORTER,
  exportCron,
  isWorkerExportSchedule,
  runStoreExporter,
  runWorkerExporter,
} from './worker-exporter.mjs';

const STORE_ID = '342a86d9e3a94da698e82d0c6e2a36f0';
const NOW = Date.now();
const WINDOW = { batchId: 'step1-a', notBefore: NOW - 60_000, expiresAt: NOW + 3_600_000 };
const tick = (scheduledTime = NOW, service = 'demo') => ({
  cron: exportCron(service),
  scheduledTime,
});
const storeTick = () => tick(NOW, STORE_EXPORTER);

function armedEnv(service, folder, names, extra = {}) {
  return {
    BATCH_COPY_DEPLOYMENT: JSON.stringify({
      service,
      environment: 'production',
      batchId: 'step1-a',
    }),
    BATCH_COPY_ACTIVATION: JSON.stringify(WINDOW),
    BATCH_COPY_SOURCES: JSON.stringify({ folder, names }),
    MIGRATION_EXPORT_TOKEN: 'writer-token',
    ...extra,
  };
}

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

test('ignores every other cron and stays inert without pins', async () => {
  assert.equal(isWorkerExportSchedule({ cron: '* * * * *' }), false);
  const other = await quiet(() =>
    runWorkerExporter({ cron: '* * * * *', scheduledTime: NOW }, {}, 'demo')
  );
  assert.equal(other.result.outcome, 'wrong_schedule');
  const unarmed = await quiet(() => runWorkerExporter(tick(), { API_KEY: 'v' }, 'demo'));
  assert.equal(unarmed.result.outcome, 'unarmed');
});

test('copies every pinned secret_text name and logs a names-only receipt', async () => {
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
    batchId: 'step1-a',
    rows: { API_KEY: 'created_equal', OLD: 'exists_equal', DIFF: 'exists_differs', GONE: 'failed' },
  });
  assert.equal(fake.stored['/migration-temp/workers/demo/API_KEY'], 'value-1');
  assert.equal(fake.stored['/migration-temp/workers/demo/DIFF'], 'theirs');
  assert.equal(lines.length, 1);
  for (const value of ['value-1', 'same', 'ours', 'theirs', 'writer-token']) {
    assert.ok(!lines[0].includes(value));
  }
});

test('a second tick reports existing equal copies', async () => {
  const fake = infisical();
  const env = armedEnv('demo', 'workers/demo', ['API_KEY'], { API_KEY: 'value-1' });
  await quiet(() => runWorkerExporter(tick(), env, 'demo', fake.fetchImpl));
  const again = await quiet(() => runWorkerExporter(tick(), env, 'demo', fake.fetchImpl));
  assert.deepEqual(again.result.rows, { API_KEY: 'exists_equal' });
});

test('refuses pins for another Worker, folder, window or the writer token itself', async () => {
  const cases = [
    armedEnv('other', 'workers/other', ['A'], { A: 'v' }),
    armedEnv('demo', 'workers/other', ['A'], { A: 'v' }),
    armedEnv('demo', 'workers/demo', ['MIGRATION_EXPORT_TOKEN']),
    armedEnv('demo', 'workers/demo', ['BATCH_COPY_SOURCES']),
    armedEnv('demo', 'workers/demo', ['A', 'A'], { A: 'v' }),
    armedEnv('demo', 'workers/demo', [], {}),
    { ...armedEnv('demo', 'workers/demo', ['A']), BATCH_COPY_ACTIVATION: '{"batchId":"x"}' },
    {
      ...armedEnv('demo', 'workers/demo', ['A']),
      BATCH_COPY_ACTIVATION: JSON.stringify({
        ...WINDOW,
        expiresAt: WINDOW.notBefore + 4 * 3_600_000,
      }),
    },
  ];
  for (const env of cases) {
    const fake = infisical();
    const { result } = await quiet(() => runWorkerExporter(tick(), env, 'demo', fake.fetchImpl));
    assert.equal(result.outcome, 'invalid_pins');
    assert.equal(fake.writes.length, 0);
  }
});

test('copies nothing outside the window or without the writer token', async () => {
  const fake = infisical();
  const env = armedEnv('demo', 'workers/demo', ['A'], { A: 'v' });
  const late = await quiet(() =>
    runWorkerExporter(tick(WINDOW.expiresAt), env, 'demo', fake.fetchImpl)
  );
  assert.equal(late.result.outcome, 'outside_window');
  const { MIGRATION_EXPORT_TOKEN: _token, ...unarmed } = env;
  const noToken = await quiet(() => runWorkerExporter(tick(), unarmed, 'demo', fake.fetchImpl));
  assert.equal(noToken.result.outcome, 'unarmed');
  assert.equal(fake.writes.length, 0);
});

test('the Store exporter reads Store bindings into the store folder', async () => {
  const fake = infisical();
  const env = armedEnv(STORE_EXPORTER, `secrets-store/${STORE_ID}`, ['SHARED', 'PLAIN'], {
    SHARED: { get: async () => 'store-value' },
    PLAIN: 'a plain string is not a Store binding',
  });
  const { result } = await quiet(() => runStoreExporter(storeTick(), env, fake.fetchImpl));
  assert.deepEqual(result.rows, { SHARED: 'created_equal', PLAIN: 'failed' });
  assert.equal(fake.stored[`/migration-temp/secrets-store/${STORE_ID}/SHARED`], 'store-value');

  const wrongFolder = {
    ...env,
    BATCH_COPY_SOURCES: JSON.stringify({ folder: 'workers/demo', names: ['SHARED'] }),
  };
  const refused = await quiet(() => runStoreExporter(storeTick(), wrongFolder, fake.fetchImpl));
  assert.equal(refused.result.outcome, 'invalid_pins');
});

test('a Store read that throws fails that row only', async () => {
  const fake = infisical();
  const env = armedEnv(STORE_EXPORTER, `secrets-store/${STORE_ID}`, ['BAD', 'GOOD'], {
    BAD: {
      get: async () => {
        throw new Error('quoted secret');
      },
    },
    GOOD: { get: async () => 'ok-value' },
  });
  const { result, lines } = await quiet(() => runStoreExporter(storeTick(), env, fake.fetchImpl));
  assert.deepEqual(result.rows, { BAD: 'failed', GOOD: 'created_equal' });
  assert.ok(!lines[0].includes('quoted secret'));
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
      STORE_EXPORTER,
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
      now = WINDOW.expiresAt;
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
