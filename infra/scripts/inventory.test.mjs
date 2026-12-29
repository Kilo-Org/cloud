import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const SCRIPT = fileURLToPath(new URL('./inventory.mjs', import.meta.url));
const GOOD = days => [
  {
    id: 'rule-1',
    enabled: true,
    conditions: { prefix: '' },
    deleteObjectsTransition: { condition: { type: 'Age', maxAge: days } },
  },
];

function baseDb() {
  return {
    fail: {},
    pageSize: 100,
    r2PageSize: 100,
    extra: false,
    d1: [
      { uuid: 'd1-a', name: 'db-a' },
      { uuid: 'd1-ss', name: 'ss-db' },
    ],
    kv: [
      { id: 'kv-a', title: 'KV_A' },
      { id: 'kv-ss', title: 'SS_KV' },
    ],
    r2: { default: [{ name: 'r2-a' }], eu: [{ name: 'r2-eu-a' }, { name: 'ss-r2' }] },
    queues: [
      { queue_id: 'q-a', queue_name: 'queue-a' },
      { queue_id: 'q-ss', queue_name: 'ss-queue' },
    ],
    hyperdrive: [{ id: 'h-a', name: 'hd-a' }],
    lifecycle: {
      'webhook-events': GOOD(2592000),
      'ai-gateway-provider-metadata': GOOD(31104000),
    },
  };
}

function page(url, items, size, omitTotalPages = false) {
  const p = Number(url.searchParams.get('page') || 1);
  const slice = items.slice((p - 1) * size, p * size);
  const info = { page: p, per_page: size, count: slice.length, total_count: items.length };
  if (!omitTotalPages) info.total_pages = Math.max(1, Math.ceil(items.length / size));
  return { slice, info };
}

function handler(db, seen) {
  return (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    seen.push({ url: url.pathname, jurisdiction: req.headers['cf-r2-jurisdiction'] });
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const failKey = Object.keys(db.fail).find(k => url.pathname.includes(k));
    if (failKey)
      return reply(db.fail[failKey], { success: false, errors: [{ code: 1, message: 'x' }] });
    const ok = (result, info) =>
      reply(200, { success: true, result, ...(info ? { result_info: info } : {}) });
    const seg = url.pathname.split('/');
    if (url.pathname.endsWith('/d1/database')) {
      const { slice, info } = page(url, db.d1, db.pageSize, true);
      if (db.lieTotal) info.total_count += 1;
      return ok(slice, info);
    }
    if (url.pathname.endsWith('/storage/kv/namespaces')) {
      const { slice, info } = page(url, db.kv, db.pageSize);
      return ok(slice, info);
    }
    if (url.pathname.endsWith('/queues')) {
      const { slice, info } = page(url, db.queues, db.pageSize);
      return ok(slice, info);
    }
    if (url.pathname.endsWith('/hyperdrive/configs')) {
      const { slice, info } = page(url, db.hyperdrive, db.pageSize);
      return ok(slice, info);
    }
    const life = /\/r2\/buckets\/([^/]+)\/lifecycle$/.exec(url.pathname);
    if (life) {
      const rules = db.lifecycle[decodeURIComponent(life[1])];
      if (!rules) return reply(404, { success: false, errors: [] });
      if (rules.status) return reply(rules.status, { success: false, errors: [] });
      return ok({ rules: rules.rules || rules });
    }
    if (url.pathname.endsWith('/r2/buckets')) {
      const jur = req.headers['cf-r2-jurisdiction'] || 'default';
      const items = db.r2[jur] || [];
      const start = Number(url.searchParams.get('cursor') || 0);
      const slice = items.slice(start, start + db.r2PageSize);
      const next = start + db.r2PageSize;
      const info = { total_count: items.length, per_page: db.r2PageSize };
      if (next < items.length) info.cursor = String(next);
      return ok({ buckets: slice }, info);
    }
    return reply(404, { success: false });
  };
}

const res = (type, values) => ({ type, values });
function declaredPlan() {
  return {
    prior_state: {
      values: {
        root_module: {
          resources: [
            res('cloudflare_d1_database', { id: 'd1-a', name: 'db-a', account_id: 'acct' }),
            res('cloudflare_workers_kv_namespace', {
              id: 'kv-a',
              title: 'KV_A',
              account_id: 'acct',
            }),
            res('cloudflare_r2_bucket', {
              name: 'r2-a',
              jurisdiction: 'default',
              account_id: 'acct',
            }),
            res('cloudflare_r2_bucket', {
              name: 'r2-eu-a',
              jurisdiction: 'eu',
              account_id: 'acct',
            }),
            res('cloudflare_queue', { id: 'q-a', queue_name: 'queue-a', account_id: 'acct' }),
            res('cloudflare_hyperdrive_config', { id: 'h-a', name: 'hd-a', account_id: 'acct' }),
          ],
        },
      },
    },
    planned_values: { values: { root_module: { resources: [] } } },
  };
}

const SELF_SERVE = {
  d1_databases: { 'ss-db': { jurisdiction: null, primary_location_hint: null } },
  r2_buckets: { 'ss-r2': { jurisdiction: 'eu', location: null } },
  kv_namespaces: ['SS_KV'],
  queues: { 'ss-queue': { jurisdiction: null, message_retention_seconds: 60 } },
};
const RETENTION = {
  buckets: [
    { bucket: 'webhook-events', jurisdiction: 'default', max_age_seconds: 2592000 },
    { bucket: 'ai-gateway-provider-metadata', jurisdiction: 'default', max_age_seconds: 31104000 },
  ],
};

async function runInventory({
  db = baseDb(),
  plan = declaredPlan(),
  selfServe = SELF_SERVE,
  exceptions = { exceptions: [] },
  retention = RETENTION,
  token = 'test-token',
  names = false,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'inventory-test-'));
  const seen = [];
  const server = createServer(handler(db, seen));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const files = {};
    for (const [name, value] of Object.entries({ plan, selfServe, exceptions, retention })) {
      files[name] = join(dir, `${name}.json`);
      writeFileSync(files[name], typeof value === 'string' ? value : JSON.stringify(value));
    }
    const shim = join(dir, 'fetch-shim.mjs');
    writeFileSync(
      shim,
      [
        'const base = process.env.TEST_API_BASE;',
        'const realFetch = globalThis.fetch;',
        'globalThis.fetch = (input, init) => {',
        '  const u = new URL(input);',
        '  return realFetch(base + u.pathname + u.search, init);',
        '};',
        '',
      ].join('\n')
    );
    const args = [
      '--import',
      shim,
      SCRIPT,
      '--plan',
      files.plan,
      '--self-serve',
      files.selfServe,
      '--exceptions',
      files.exceptions,
      '--retention',
      files.retention,
    ];
    if (names) args.push('--names');
    const out = await new Promise(resolve => {
      const child = spawn(process.execPath, args, {
        env: {
          ...process.env,
          CLOUDFLARE_API_TOKEN: token,
          CLOUDFLARE_ACCOUNT_ID: 'acct',
          TEST_API_BASE: `http://127.0.0.1:${server.address().port}`,
        },
      });
      let text = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
      child.stdout.on('data', d => {
        text += d;
      });
      child.stderr.on('data', d => {
        text += d;
      });
      child.on('close', status => {
        clearTimeout(timer);
        resolve({ status, text });
      });
    });
    return { status: out.status, text: out.text, seen };
  } finally {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
}

const line = (text, key) => text.split('\n').find(l => l.startsWith(`inventory ${key} `));

test('declared plus self-serve live resources are clean, exit 0, six lines', async () => {
  const r = await runInventory();
  assert.equal(r.status, 0, r.text);
  for (const k of ['d1', 'kv', 'r2', 'queues', 'hyperdrive'])
    assert.equal(line(r.text, k), `inventory ${k} clean undeclared=0`);
  assert.equal(line(r.text, 'r2-retention'), 'inventory r2-retention clean mismatches=0');
});

test('page two: an undeclared resource on page 2 is drift, not clean', async () => {
  const db = baseDb();
  db.pageSize = 2;
  db.d1.push({ uuid: 'd1-canary', name: 'canary-db' });
  const r = await runInventory({ db });
  assert.equal(r.status, 2, r.text);
  assert.equal(line(r.text, 'd1'), 'inventory d1 drift undeclared=1');
});

test('r2 cursor page two: undeclared bucket behind a cursor is drift', async () => {
  const db = baseDb();
  db.r2PageSize = 1;
  db.r2.default.push({ name: 'r2-canary' });
  const r = await runInventory({ db });
  assert.equal(line(r.text, 'r2'), 'inventory r2 drift undeclared=1');
});

test('403 is unchecked denied, never an empty clean list', async () => {
  const db = baseDb();
  db.fail = { '/storage/kv/namespaces': 403 };
  const r = await runInventory({ db });
  assert.equal(r.status, 1, r.text);
  assert.equal(line(r.text, 'kv'), 'inventory kv unchecked error=denied');
  assert.equal(line(r.text, 'd1'), 'inventory d1 clean undeclared=0');
});

test('persistent 500 is unchecked after retries', async () => {
  const db = baseDb();
  db.fail = { '/queues': 500 };
  const r = await runInventory({ db });
  assert.equal(r.status, 1, r.text);
  assert.equal(line(r.text, 'queues'), 'inventory queues unchecked error=http_500');
});

test('jurisdiction: EU buckets are read with the jurisdiction header', async () => {
  const db = baseDb();
  db.r2.eu.push({ name: 'r2-eu-canary' });
  const r = await runInventory({ db });
  assert.equal(line(r.text, 'r2'), 'inventory r2 drift undeclared=1');
  assert.ok(r.seen.some(s => s.url.endsWith('/r2/buckets') && s.jurisdiction === 'eu'));
  assert.ok(r.seen.some(s => s.url.endsWith('/r2/buckets') && s.jurisdiction === 'default'));
});

test('self-serve set counts as declared; dropping it would drift', async () => {
  const r = await runInventory({ selfServe: {} });
  assert.match(line(r.text, 'd1'), /drift undeclared=1/);
  assert.match(line(r.text, 'r2'), /drift undeclared=1/);
  assert.match(line(r.text, 'queues'), /drift undeclared=1/);
});

test('retention: disabled rule is a mismatch', async () => {
  const db = baseDb();
  db.lifecycle['webhook-events'] = [{ ...GOOD(2592000)[0], enabled: false }];
  const r = await runInventory({ db });
  assert.equal(r.status, 2, r.text);
  assert.equal(line(r.text, 'r2-retention'), 'inventory r2-retention drift mismatches=1');
});

test('retention: prefix-only rule is a mismatch', async () => {
  const db = baseDb();
  db.lifecycle['webhook-events'][0].conditions.prefix = 'events/';
  const r = await runInventory({ db });
  assert.equal(line(r.text, 'r2-retention'), 'inventory r2-retention drift mismatches=1');
});

test('retention: shorter or conflicting earlier deletion is a mismatch', async () => {
  const db = baseDb();
  db.lifecycle['webhook-events'] = GOOD(86400);
  let r = await runInventory({ db });
  assert.equal(line(r.text, 'r2-retention'), 'inventory r2-retention drift mismatches=1');
  const db2 = baseDb();
  db2.lifecycle['webhook-events'].push({
    id: 'rule-2',
    enabled: true,
    conditions: { prefix: '' },
    deleteObjectsTransition: { condition: { type: 'Age', maxAge: 3600 } },
  });
  r = await runInventory({ db: db2 });
  assert.equal(line(r.text, 'r2-retention'), 'inventory r2-retention drift mismatches=1');
});

test('retention: earlier deletion for a prefix or by date is a mismatch, multipart abort is not', async () => {
  const db = baseDb();
  db.lifecycle['webhook-events'].push({
    id: 'rule-prefix',
    enabled: true,
    conditions: { prefix: 'events/' },
    deleteObjectsTransition: { condition: { type: 'Age', maxAge: 3600 } },
  });
  let r = await runInventory({ db });
  assert.equal(line(r.text, 'r2-retention'), 'inventory r2-retention drift mismatches=1');
  const db2 = baseDb();
  db2.lifecycle['webhook-events'].push({
    id: 'rule-date',
    enabled: true,
    conditions: { prefix: '' },
    deleteObjectsTransition: { condition: { type: 'Date', date: '2030-01-01T00:00:00Z' } },
  });
  r = await runInventory({ db: db2 });
  assert.equal(line(r.text, 'r2-retention'), 'inventory r2-retention drift mismatches=1');
  const db3 = baseDb();
  db3.lifecycle['webhook-events'].push({
    id: 'rule-abort',
    enabled: true,
    conditions: { prefix: '' },
    abortMultipartUploadTransition: { condition: { type: 'Age', maxAge: 3600 } },
  });
  r = await runInventory({ db: db3 });
  assert.equal(line(r.text, 'r2-retention'), 'inventory r2-retention clean mismatches=0');
});

test('retention: missing lifecycle rules are a mismatch', async () => {
  const db = baseDb();
  delete db.lifecycle['ai-gateway-provider-metadata'];
  const r = await runInventory({ db });
  assert.equal(line(r.text, 'r2-retention'), 'inventory r2-retention drift mismatches=1');
});

test('default output never leaks an undeclared name or id; --names prints the name locally', async () => {
  const db = baseDb();
  db.d1.push({ uuid: 'd1-canary-id', name: 'canary-secret-db' });
  const r = await runInventory({ db });
  assert.equal(line(r.text, 'd1'), 'inventory d1 drift undeclared=1');
  assert.equal(r.text.includes('canary-secret-db'), false);
  assert.equal(r.text.includes('d1-canary-id'), false);
  const named = await runInventory({ db, names: true });
  assert.ok(named.text.includes('canary-secret-db'), named.text);
});

test('exceptions: exact sha256 of type:id suppresses one undeclared resource', async () => {
  const db = baseDb();
  db.hyperdrive.push({ id: 'h-canary', name: 'hd-canary' });
  const sha = createHash('sha256').update('hyperdrive:h-canary').digest('hex');
  const exceptions = {
    exceptions: [{ sha256: sha, type: 'hyperdrive', reason: 'test', owner: 'test-owner' }],
  };
  const r = await runInventory({ db, exceptions });
  assert.equal(line(r.text, 'hyperdrive'), 'inventory hyperdrive clean undeclared=0');
  const wrong = { exceptions: [{ ...exceptions.exceptions[0], sha256: '0'.repeat(64) }] };
  const r2run = await runInventory({ db, exceptions: wrong });
  assert.equal(line(r2run.text, 'hyperdrive'), 'inventory hyperdrive drift undeclared=1');
});

test('malformed plan makes every type unchecked and exit 1', async () => {
  const r = await runInventory({ plan: 'not json{' });
  assert.equal(r.status, 1, r.text);
  for (const k of ['d1', 'kv', 'r2', 'queues', 'hyperdrive', 'r2-retention'])
    assert.match(line(r.text, k), /unchecked/);
});

test('missing token makes every type unchecked', async () => {
  const r = await runInventory({ token: '' });
  assert.equal(r.status, 1, r.text);
  assert.equal(line(r.text, 'd1'), 'inventory d1 unchecked error=missing_token');
});

test('duplicate live ids and incomplete pagination are unchecked malformed', async () => {
  const db = baseDb();
  db.kv.push({ id: 'kv-a', title: 'KV_A_CLONE' });
  let r = await runInventory({ db });
  assert.equal(line(r.text, 'kv'), 'inventory kv unchecked error=malformed_response');
  const db2 = baseDb();
  db2.lieTotal = true;
  r = await runInventory({ db: db2 });
  assert.equal(line(r.text, 'd1'), 'inventory d1 unchecked error=malformed_response');
});

test('malformed exceptions file is unchecked, never clean', async () => {
  const r = await runInventory({
    exceptions: { exceptions: [{ sha256: 'zz', type: 'd1', reason: 'x', owner: 'y' }] },
  });
  assert.equal(r.status, 1, r.text);
  assert.match(line(r.text, 'd1'), /unchecked error=malformed_exceptions/);
});

test('nested child modules in prior_state count as declared', async () => {
  const plan = declaredPlan();
  plan.prior_state.values.root_module.child_modules = [
    { resources: [res('cloudflare_queue', { id: 'q-child', queue_name: 'queue-child' })] },
  ];
  const db = baseDb();
  db.queues.push({ queue_id: 'q-child', queue_name: 'queue-child' });
  const r = await runInventory({ db, plan });
  assert.equal(line(r.text, 'queues'), 'inventory queues clean undeclared=0');
});
