import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { jsoncToJson } from '../../jsonc.mjs';
import { ALLOWED, RUN as COMMITTED, exportSecrets } from './secret-export.mjs';

const BEARER = 'b'.repeat(64);
const RUN = {
  batchId: 'step1-test',
  bearerSha256: createHash('sha256').update(BEARER).digest('hex'),
  windowStart: 1_000_000,
  windowEnd: 1_000_000 + 2 * 60 * 60_000,
};
const URL_OK = 'https://worker.example/__step1-secret-export';
const FOLDER = 'workers/kilo-mcp';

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
      const key = `${body.secretPath}/${name}`;
      if (Object.hasOwn(stored, key)) return Response.json({}, { status: 400 });
      stored[key] = body.secretValue;
      return Response.json({ secret: { secretKey: name, version: 1 } });
    }
    const value = stored[`${searchParams.get('secretPath')}/${name}`];
    return value === undefined
      ? Response.json({}, { status: 404 })
      : Response.json({ secret: { secretKey: name, secretValue: value } });
  }
  return { fetchImpl, stored, calls };
}

/** An env that records every binding name the export looks at. */
function recordingEnv(values) {
  const reads = [];
  const env = new Proxy(values, {
    get(target, key) {
      reads.push(String(key));
      return target[key];
    },
    getOwnPropertyDescriptor(target, key) {
      reads.push(String(key));
      return Object.getOwnPropertyDescriptor(target, key);
    },
  });
  return { env, reads };
}

const request = ({
  url = URL_OK,
  method = 'POST',
  bearer = BEARER,
  token = 'writer-token',
  names = ['MCP_TOKEN_SECRET'],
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
  const fake = infisical();
  const options = { run: RUN, fetchImpl: fake.fetchImpl, now: () => RUN.windowStart + 1 };
  const env = { MCP_TOKEN_SECRET: 'value-1' };
  for (const req of [
    request({ method: 'GET' }),
    request({ url: 'https://worker.example/other/__step1-secret-export' }),
    request({ url: 'https://worker.example/__step1-secret-export/' }),
    request({ bearer: 'wrong' }),
    request({ bearer: null }),
    request({ token: null }),
  ]) {
    assert.equal(await exportSecrets(req, env, FOLDER, options), undefined);
  }
  for (const time of [RUN.windowStart - 1, RUN.windowEnd]) {
    assert.equal(
      await exportSecrets(request(), env, FOLDER, { ...options, now: () => time }),
      undefined
    );
  }
  assert.deepEqual(fake.calls, []);
});

test('the window is checked again after the bearer digest', async () => {
  let time = RUN.windowEnd - 1;
  const fake = infisical();
  // The digest await is the only await before the second window check.
  const now = () => {
    const current = time;
    time = RUN.windowEnd;
    return current;
  };
  assert.equal(
    await exportSecrets(request(), { MCP_TOKEN_SECRET: 'v' }, FOLDER, {
      run: RUN,
      fetchImpl: fake.fetchImpl,
      now,
    }),
    undefined
  );
  assert.deepEqual(fake.calls, []);
});

test('copies only allowlisted string values; other names are never read', async () => {
  const fake = infisical();
  let called = false;
  const { env, reads } = recordingEnv({
    MCP_TOKEN_SECRET: 'value-1',
    PREVIEW_HOST_SUFFIX: 'plain-var',
    OAUTH_KV: {
      get: () => {
        called = true;
        return 'kv';
      },
    },
  });
  const options = { run: RUN, fetchImpl: fake.fetchImpl, now: () => RUN.windowStart + 1 };
  const names = ['MCP_TOKEN_SECRET', 'PREVIEW_HOST_SUFFIX', 'OAUTH_KV'];
  const response = await exportSecrets(request({ names }), env, FOLDER, options);
  const text = await response.text();
  assert.deepEqual(JSON.parse(text), {
    batchId: 'step1-test',
    folder: FOLDER,
    rows: {
      MCP_TOKEN_SECRET: 'created_equal',
      PREVIEW_HOST_SUFFIX: 'not_allowed',
      OAUTH_KV: 'not_allowed',
    },
  });
  assert.deepEqual(reads, ['MCP_TOKEN_SECRET']);
  assert.equal(called, false);
  assert.equal(fake.stored['/migration-temp/workers/kilo-mcp/MCP_TOKEN_SECRET'], 'value-1');
  for (const secret of ['value-1', 'plain-var', 'writer-token', BEARER])
    assert.ok(!text.includes(secret));
  // A repeated request is harmless: the copy already exists and is equal.
  const again = await exportSecrets(request(), env, FOLDER, options);
  assert.deepEqual((await again.json()).rows, { MCP_TOKEN_SECRET: 'exists_equal' });
  // An allowlisted name bound to an object is not called: it fails.
  const objectEnv = { MCP_TOKEN_SECRET: { get: () => assert.fail('called') } };
  const objectResponse = await exportSecrets(request(), objectEnv, FOLDER, options);
  assert.deepEqual((await objectResponse.json()).rows, { MCP_TOKEN_SECRET: 'failed' });
  // A folder without an allowlist exports nothing.
  const other = await exportSecrets(request(), { MCP_TOKEN_SECRET: 'v' }, 'workers/other', options);
  assert.deepEqual((await other.json()).rows, { MCP_TOKEN_SECRET: 'not_allowed' });
});

test('an authenticated request with a malformed name list gets 400 and copies nothing', async () => {
  for (const names of [[], ['A', 'A'], 'MCP_TOKEN_SECRET', [1]]) {
    const fake = infisical();
    const response = await exportSecrets(request({ names }), { A: 'v' }, FOLDER, {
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
  let time = RUN.windowStart;
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init.method);
    time = RUN.windowEnd;
    return new Response('', { status: 503 });
  };
  const response = await exportSecrets(
    request({ names: ['MCP_TOKEN_SECRET'] }),
    { MCP_TOKEN_SECRET: 'a' },
    FOLDER,
    { run: RUN, fetchImpl, sleep: async () => {}, now: () => time }
  );
  assert.deepEqual((await response.json()).rows, { MCP_TOKEN_SECRET: 'failed' });
  assert.deepEqual(calls, ['POST']);
});

test('the committed run is a two-hour window and a bearer digest', () => {
  assert.match(COMMITTED.bearerSha256, /^[0-9a-f]{64}$/);
  assert.ok(COMMITTED.windowEnd > COMMITTED.windowStart);
  assert.ok(COMMITTED.windowEnd - COMMITTED.windowStart <= 2 * 60 * 60_000);
});

test('each hooked Worker checks the path first and exports into its own allowlisted folder', () => {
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
    assert.ok(ALLOWED[`workers/${name}`]?.length > 0, `workers/${name} has an allowlist`);
  }
  for (const names of Object.values(ALLOWED)) {
    assert.ok(
      names.every(n => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(n) && !/^(?:STS|UTS)_/.test(n))
    );
  }
});
