import assert from 'node:assert/strict';
import test from 'node:test';

import { cloudflareApi, readScripts } from './cloudflare-api.mjs';
import {
  activationWindow,
  committedCrons,
  releaseVerdict,
  repoWorkerNames,
  storePlan,
  waves,
} from './export-activation.mjs';
import { EXPORT_WORKERS } from './export-coverage.mjs';
import { EXPORT_CRONS, exportCron } from './worker-exporter.mjs';

const NOW = Date.UTC(2026, 10, 29, 12);
const STORE_ID = '342a86d9e3a94da698e82d0c6e2a36f0';

test('the activation window starts now and lasts at most three hours', () => {
  assert.deepEqual(activationWindow({ batchId: 'step1-a', windowMinutes: 120 }, NOW), {
    batchId: 'step1-a',
    notBefore: NOW,
    expiresAt: NOW + 120 * 60_000,
  });
  for (const input of [
    { batchId: 'Bad', windowMinutes: 10 },
    { batchId: 'b', windowMinutes: 181 },
    { batchId: 'b', windowMinutes: 0 },
  ]) {
    assert.throws(() => activationWindow(input, NOW));
  }
});

test('runs only on the last successful production deploy and never beside one', () => {
  releaseVerdict({ sha: 'abc', lastReleaseSha: 'abc', activeRuns: 0 });
  assert.throws(
    () => releaseVerdict({ sha: 'new', lastReleaseSha: 'old', activeRuns: 0 }),
    /not the last successful production deploy/
  );
  assert.throws(() => releaseVerdict({ sha: 'abc', lastReleaseSha: undefined, activeRuns: 0 }));
  assert.throws(
    () => releaseVerdict({ sha: 'abc', lastReleaseSha: 'abc', activeRuns: 1 }),
    /queued or running/
  );
});

test('reads production and env Worker names and committed crons from the services configs', () => {
  const { production, other } = repoWorkerNames();
  for (const { service } of EXPORT_WORKERS) assert.ok(production.has(service), service);
  assert.ok(production.has('pages-dev'));
  assert.ok(production.has('sts'));
  assert.ok(!production.has('usage-ingest-staging'));
  assert.ok(other.has('usage-ingest-staging'));
  // kilo-mcp has no committed cron: clean must deploy an explicit empty list.
  assert.deepEqual(committedCrons('services/kilo-mcp'), []);
  assert.deepEqual(committedCrons('services/container-usage-meter'), ['*/5 * * * *']);
});

test('states the request count per tick wave', () => {
  const entries = [
    { script: 'kilo-mcp', names: ['A', 'B'] },
    { script: 'kilo-chat', names: ['C'] },
  ];
  const result = waves(entries);
  assert.deepEqual(
    result.map(({ cron }) => cron),
    EXPORT_CRONS
  );
  assert.equal(
    result.reduce((sum, wave) => sum + wave.requests, 0),
    6
  );
  const mcp = result.find(({ cron }) => cron === exportCron('kilo-mcp'));
  assert.ok(mcp.names >= 2 && mcp.requests === 2 * mcp.names);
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
      schedules: [],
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
      schedules: [{ cron: '0-59/5 * * * *' }],
    },
    'step1-secrets-store-export': {
      secrets: [{ name: 'MIGRATION_EXPORT_TOKEN', type: 'secret_text' }],
      bindings: [
        {
          type: 'secrets_store_secret',
          name: 'UTS_SIGNER',
          store_id: STORE_ID,
          secret_name: 'UTS_SIGNER',
        },
      ],
      schedules: [],
    },
  };
  const storeSecrets = [
    { id: 'a', name: 'UTS_SIGNER', scopes: ['workers'], value: 'never-listed' },
    { id: 'b', name: 'NEXTAUTH_SECRET_PROD', scopes: ['workers'] },
    { id: 'c', name: 'UNBOUND', scopes: ['workers'] },
  ];
  async function fetchImpl(url, init) {
    const { pathname, searchParams } = new URL(url);
    assert.equal(init.headers.authorization, 'Bearer cf-token');
    const path = pathname.replace(/^\/client\/v4\/accounts\/[0-9a-f]{32}/, '');
    const ok = (result, info) => Response.json({ success: true, result, result_info: info });
    if (path === '/workers/scripts') return ok(Object.keys(scripts).map(id => ({ id })));
    const script = /^\/workers\/scripts\/([^/]+)(\/secrets|\/settings|\/schedules)?$/.exec(path);
    if (script) {
      const entry = scripts[decodeURIComponent(script[1])];
      if (init.method === 'DELETE') {
        if (!deleted.includes(script[1])) return Response.json({ success: false }, { status: 404 });
        return ok(null);
      }
      if (!entry) return Response.json({ success: false }, { status: 404 });
      if (script[2] === '/schedules') return ok({ schedules: entry.schedules });
      return script[2] === '/secrets' ? ok(entry.secrets) : ok({ bindings: entry.bindings });
    }
    if (path === '/secrets_store/stores') return ok(stores, { total_pages: 1 });
    if (path === `/secrets_store/stores/${STORE_ID}/secrets`) {
      const page = Number(searchParams.get('page'));
      return ok(page === 1 ? storeSecrets.slice(0, 2) : storeSecrets.slice(2), { total_pages: 2 });
    }
    throw new Error(`unexpected ${init.method} ${path}`);
  }
  return cloudflareApi({ token: 'cf-token', fetchImpl });
}

test('plans the one Secrets Store across pages, ignoring a stale Store exporter', async () => {
  const api = fakeCloudflare();
  const scripts = await readScripts(api);
  assert.deepEqual(await storePlan(api, scripts), {
    storeId: STORE_ID,
    names: ['NEXTAUTH_SECRET_PROD', 'UNBOUND'],
    excluded: [{ name: 'UTS_SIGNER', reason: 'token_service_script' }],
    gaps: [],
  });
});

test('refuses to guess between several stores', async () => {
  const api = fakeCloudflare({
    stores: [
      { id: STORE_ID, name: 'a' },
      { id: 'f'.repeat(32), name: 'b' },
    ],
  });
  await assert.rejects(storePlan(api, []), /Expected one Secrets Store, found 2/);
});

test('names-only API helpers: schedules, missing scripts and idempotent deletes', async () => {
  const api = fakeCloudflare({ deleted: ['step1-secrets-store-export'] });
  assert.deepEqual(await api.schedules('session-ingest'), ['0-59/5 * * * *']);
  assert.equal(await api.schedules('absent'), undefined);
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
