import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { jsoncToJson } from '../../jsonc.mjs';

const BEARER = 'b'.repeat(64);
const RUN = {
  batchId: 'step1-test',
  bearerSha256: createHash('sha256').update(BEARER).digest('hex'),
  windowStart: 1_000_000,
  windowEnd: 1_000_000 + 2 * 60 * 60_000,
};
const URL_OK = 'https://worker.example/__step1-secret-export';
let copies = 0;
// The one-use flag is per isolate (module instance): each test loads its own.
const load = () => import(`./secret-export.mjs?copy=${++copies}`);

/** Infisical stand-in recording every request; `stored` maps "<path>/<name>" to a value. */
function infisical() {
  const stored = {};
  const calls = [];
  async function fetchImpl(url, init) {
    calls.push(init.method);
    const { pathname, searchParams } = new URL(url);
    const name = decodeURIComponent(pathname.split('/').at(-1));
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      stored[`${body.secretPath}/${name}`] = body.secretValue;
      return Response.json({ secret: { secretKey: name, version: 1 } });
    }
    const value = stored[`${searchParams.get('secretPath')}/${name}`];
    return value === undefined
      ? Response.json({}, { status: 404 })
      : Response.json({ secret: { secretKey: name, secretValue: value } });
  }
  return { fetchImpl, stored, calls };
}

const request = ({
  url = URL_OK,
  method = 'POST',
  bearer = BEARER,
  token = 'writer-token',
  names = ['API_KEY'],
} = {}) =>
  new Request(url, {
    method,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(token ? { 'x-step1-writer-token': token } : {}),
    },
    body: method === 'POST' ? JSON.stringify({ names }) : undefined,
  });

test('anything but an authenticated POST to the exact path inside the window falls through', async () => {
  const { exportSecrets } = await load();
  const fake = infisical();
  const options = { run: RUN, fetchImpl: fake.fetchImpl, now: () => RUN.windowStart + 1 };
  const env = { API_KEY: 'value-1' };
  for (const req of [
    request({ method: 'GET' }),
    request({ url: 'https://worker.example/other/__step1-secret-export' }),
    request({ url: 'https://worker.example/__step1-secret-export/' }),
    request({ bearer: 'wrong' }),
    request({ bearer: null }),
    request({ token: null }),
  ]) {
    assert.equal(await exportSecrets(req, env, 'workers/demo', options), undefined);
  }
  for (const time of [RUN.windowStart - 1, RUN.windowEnd]) {
    assert.equal(
      await exportSecrets(request(), env, 'workers/demo', { ...options, now: () => time }),
      undefined
    );
  }
  assert.deepEqual(fake.calls, []);
});

test('copies the requested names once, names-only, then falls through', async () => {
  const { exportSecrets } = await load();
  const fake = infisical();
  const options = { run: RUN, fetchImpl: fake.fetchImpl, now: () => RUN.windowStart + 1 };
  const env = { API_KEY: 'value-1', STORE_ONE: { get: async () => 'store-value' } };
  const response = await exportSecrets(
    request({ names: ['API_KEY', 'STORE_ONE', 'MISSING'] }),
    env,
    'workers/demo',
    options
  );
  const text = await response.text();
  assert.deepEqual(JSON.parse(text), {
    batchId: 'step1-test',
    folder: 'workers/demo',
    rows: { API_KEY: 'created_equal', STORE_ONE: 'created_equal', MISSING: 'failed' },
  });
  assert.equal(fake.stored['/migration-temp/workers/demo/API_KEY'], 'value-1');
  assert.equal(fake.stored['/migration-temp/workers/demo/STORE_ONE'], 'store-value');
  for (const secret of ['value-1', 'store-value', 'writer-token', BEARER])
    assert.ok(!text.includes(secret));
  // One use per isolate.
  assert.equal(await exportSecrets(request(), env, 'workers/demo', options), undefined);
});

test('an authenticated request with bad names gets 400 and copies nothing', async () => {
  for (const names of [[], ['A', 'A'], ['STS_KEY'], ['UTS_KEY'], ['bad-name'], 'API_KEY']) {
    const { exportSecrets } = await load();
    const fake = infisical();
    const response = await exportSecrets(request({ names }), { A: 'v' }, 'workers/demo', {
      run: RUN,
      fetchImpl: fake.fetchImpl,
      now: () => RUN.windowStart,
    });
    assert.equal(response.status, 400);
    assert.equal(await response.text(), '');
    assert.deepEqual(fake.calls, []);
  }
});

test('no Infisical request starts after the window end, retries included', async () => {
  const { exportSecrets } = await load();
  let time = RUN.windowStart;
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init.method);
    time = RUN.windowEnd;
    return new Response('', { status: 503 });
  };
  const response = await exportSecrets(
    request({ names: ['A', 'B'] }),
    { A: 'a', B: 'b' },
    'workers/demo',
    { run: RUN, fetchImpl, sleep: async () => {}, now: () => time }
  );
  assert.deepEqual((await response.json()).rows, { A: 'failed', B: 'failed' });
  assert.deepEqual(calls, ['POST']);
});

test('the committed run is a two-hour window and a bearer digest', async () => {
  const { RUN: committed } = await load();
  assert.match(committed.bearerSha256, /^[0-9a-f]{64}$/);
  assert.ok(committed.windowEnd > committed.windowStart);
  assert.ok(committed.windowEnd - committed.windowStart <= 2 * 60 * 60_000);
});

test('each hooked Worker checks the path first and exports into its own folder', () => {
  const hooks = {
    'services/cloud-agent-next': 'src/server.ts',
    'services/code-review-infra': 'src/index.ts',
    'services/kilo-mcp': 'src/index.ts',
    'services/kiloclaw': 'src/index.ts',
  };
  for (const [folder, entry] of Object.entries(hooks)) {
    const root = new URL(`../../../${folder}/`, import.meta.url);
    const { name } = JSON.parse(jsoncToJson(readFileSync(new URL('wrangler.jsonc', root), 'utf8')));
    const source = readFileSync(new URL(entry, root), 'utf8');
    assert.match(
      source,
      /if \(!(?:request|incoming)\.url\.endsWith\(SECRET_EXPORT_PATH\)\) return /,
      folder
    );
    assert.ok(source.includes(`'workers/${name}'`), `${folder} exports into workers/${name}`);
  }
});
