import assert from 'node:assert/strict';
import test from 'node:test';

import { cloudflareApi, readScripts } from './cloudflare-api.mjs';
import {
  activationWindow,
  deployCommand,
  repoWorkerNames,
  storePlan,
} from './export-activation.mjs';
import { EXPORT_WORKERS } from './export-coverage.mjs';

const NOW = Date.UTC(2026, 10, 29, 12);
const STORE_ID = '342a86d9e3a94da698e82d0c6e2a36f0';

test('the activation window is at most three hours and not yet ended', () => {
  assert.deepEqual(
    activationWindow({ batchId: 'step1-a', startUtc: '', windowMinutes: 120 }, NOW),
    {
      batchId: 'step1-a',
      notBefore: NOW,
      expiresAt: NOW + 120 * 60_000,
    }
  );
  const start = '2026-11-29T13:00:00Z';
  assert.equal(
    activationWindow({ batchId: 'b', startUtc: start, windowMinutes: 1 }, NOW).notBefore,
    Date.parse(start)
  );
  for (const input of [
    { batchId: 'Bad', startUtc: '', windowMinutes: 10 },
    { batchId: 'b', startUtc: '', windowMinutes: 181 },
    { batchId: 'b', startUtc: '', windowMinutes: 0 },
    { batchId: 'b', startUtc: 'yesterday', windowMinutes: 10 },
    { batchId: 'b', startUtc: '2026-11-29T00:00:00Z', windowMinutes: 10 },
  ]) {
    assert.throws(() => activationWindow(input, NOW));
  }
});

test('export deploys the overlay; clean deploys the committed config', () => {
  assert.equal(
    deployCommand({ mode: 'export', service: 'kilo-mcp' }),
    'deploy --config wrangler.worker-export.jsonc'
  );
  assert.equal(deployCommand({ mode: 'clean', service: 'kilo-mcp' }), 'deploy');
  const runtime = 'deploy --config wrangler.runtime-generated.json --var X:y';
  assert.equal(
    deployCommand({ mode: 'export', service: 'cloud-agent-next', runtimeCommand: runtime }),
    'deploy --config wrangler.worker-export.jsonc --var X:y dist/worker/index.js --no-bundle --upload-source-maps'
  );
  assert.equal(
    deployCommand({ mode: 'clean', service: 'cloud-agent-next', runtimeCommand: runtime }),
    `${runtime} dist/worker/index.js --no-bundle --upload-source-maps`
  );
  assert.throws(() => deployCommand({ mode: 'export', service: 'pages-dev' }));
  assert.throws(() => deployCommand({ mode: 'off', service: 'kilo-mcp' }));
  assert.throws(() =>
    deployCommand({
      mode: 'clean',
      service: 'kilo-mcp',
      runtimeCommand: 'deploy --config wrangler.worker-export.jsonc',
    })
  );
});

test('reads production and env Worker names from the committed services configs', () => {
  const { production, other } = repoWorkerNames();
  for (const { service } of EXPORT_WORKERS) assert.ok(production.has(service), service);
  assert.ok(production.has('pages-dev'));
  assert.ok(production.has('sts'));
  assert.ok(!production.has('usage-ingest-staging'));
  assert.ok(other.has('usage-ingest-staging'));
});

/** Cloudflare API stand-in serving names-only fixtures. */
function fakeCloudflare({
  stores = [{ id: STORE_ID, name: 'default_secrets_store' }],
  deleted = [],
} = {}) {
  const scripts = {
    uts: {
      secrets: [{ name: 'UTS_KEY', type: 'secret_text' }],
      bindings: [
        { type: 'secrets_store_secret', name: 'S', store_id: STORE_ID, secret_name: 'UTS_SIGNER' },
      ],
    },
    'session-ingest': {
      secrets: [],
      bindings: [
        {
          type: 'secrets_store_secret',
          name: 'N',
          store_id: STORE_ID,
          secret_name: 'NEXTAUTH_SECRET_PROD',
        },
        { type: 'plain_text', name: 'ENVIRONMENT' },
      ],
    },
  };
  const storeSecrets = [
    { id: 'a', name: 'UTS_SIGNER', scopes: ['workers'], value: 'never-listed' },
    { id: 'b', name: 'NEXTAUTH_SECRET_PROD', scopes: ['workers'] },
    { id: 'c', name: 'UNBOUND', scopes: ['workers'] },
  ];
  const calls = [];
  async function fetchImpl(url, init) {
    const { pathname, searchParams } = new URL(url);
    calls.push(`${init.method} ${pathname}`);
    assert.equal(init.headers.authorization, 'Bearer cf-token');
    const path = pathname.replace(/^\/client\/v4\/accounts\/[0-9a-f]{32}/, '');
    const ok = (result, info) => Response.json({ success: true, result, result_info: info });
    if (path === '/workers/scripts') return ok(Object.keys(scripts).map(id => ({ id })));
    const script = /^\/workers\/scripts\/([^/]+)(\/secrets|\/settings)?$/.exec(path);
    if (script) {
      const entry = scripts[decodeURIComponent(script[1])];
      if (init.method === 'DELETE') {
        if (!deleted.includes(script[1])) return Response.json({ success: false }, { status: 404 });
        return ok(null);
      }
      if (!entry) return Response.json({ success: false }, { status: 404 });
      return script[2] === '/secrets' ? ok(entry.secrets) : ok({ bindings: entry.bindings });
    }
    if (path === '/secrets_store/stores') return ok(stores, { total_pages: 1 });
    if (path === `/secrets_store/stores/${STORE_ID}/secrets`) {
      // Two pages of one or two entries each.
      const page = Number(searchParams.get('page'));
      return ok(page === 1 ? storeSecrets.slice(0, 2) : storeSecrets.slice(2), { total_pages: 2 });
    }
    throw new Error(`unexpected ${init.method} ${path}`);
  }
  return { api: cloudflareApi({ token: 'cf-token', fetchImpl }), calls };
}

test('plans the one Secrets Store from names-only lists across pages', async () => {
  const { api } = fakeCloudflare();
  const scripts = await readScripts(api);
  assert.deepEqual(
    scripts.map(({ name }) => name),
    ['uts', 'session-ingest']
  );
  assert.deepEqual(await storePlan(api, scripts), {
    storeId: STORE_ID,
    names: ['NEXTAUTH_SECRET_PROD', 'UNBOUND'],
    excluded: [{ name: 'UTS_SIGNER', reason: 'token_service_script' }],
    gaps: [],
  });
});

test('refuses to guess between several stores', async () => {
  const { api } = fakeCloudflare({
    stores: [
      { id: STORE_ID, name: 'a' },
      { id: 'f'.repeat(32), name: 'b' },
    ],
  });
  await assert.rejects(storePlan(api, []), /Expected one Secrets Store, found 2/);
});

test('names-only API helpers: missing scripts and idempotent deletes', async () => {
  const { api } = fakeCloudflare({ deleted: ['step1-secrets-store-export'] });
  assert.equal(await api.secrets('absent'), undefined);
  assert.equal(await api.bindings('absent'), undefined);
  assert.equal(await api.deleteScript('step1-secrets-store-export'), 'deleted');
  assert.equal(await api.deleteScript('d82-worker-claim-production'), 'absent');
  assert.throws(() => cloudflareApi({ token: '' }), /CLOUDFLARE_API_TOKEN unset/);
  const failing = cloudflareApi({
    token: 'cf-token',
    fetchImpl: async () =>
      Response.json({ success: false, errors: [{ message: 'quoted' }] }, { status: 403 }),
  });
  await assert.rejects(failing.scripts(), error => {
    assert.match(error.message, /HTTP 403/);
    assert.doesNotMatch(error.message, /quoted/);
    return true;
  });
});
