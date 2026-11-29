import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire, findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createManifest } from './manifest.mjs';
import { runRuntimeAdmission } from './runtime-admission.mjs';

// Use the same pinned Miniflare closure as runtime-copy/workerd.test.mjs.
const poolPackage = findPackageJSON(
  '@cloudflare/vitest-pool-workers',
  new URL('../../../services/notifications/package.json', import.meta.url)
);
const { Miniflare } = createRequire(realpathSync(poolPackage))('miniflare');

const key = 'batch-copy/fixture-batch/workers/fixture-service/staging';

async function withClaims(persist, run) {
  const mf = new Miniflare({
    host: '127.0.0.1',
    port: 0,
    durableObjectsPersist: persist,
    modulesRoot: import.meta.dirname,
    modules: [
      {
        type: 'ESModule',
        path: join(import.meta.dirname, 'worker-claim.test-entry.mjs'),
        contents: "export { WorkerClaim } from './worker-claim.mjs'; export default {};",
      },
      { type: 'ESModule', path: join(import.meta.dirname, 'worker-claim.mjs') },
    ],
    compatibilityDate: '2026-06-01',
    durableObjects: { CLAIMS: { className: 'WorkerClaim', useSQLite: true } },
    outboundService: async () => {
      throw new Error('unexpected_outbound_request');
    },
  });
  try {
    const claims = await mf.getDurableObjectNamespace('CLAIMS');
    await run(claim => claims.getByName(claim.key).createClaim(claim), claims);
  } finally {
    await mf.dispose();
  }
}

function openWindow() {
  const now = Date.now();
  return { notBefore: now - 60_000, expiresAt: now + 60_000 };
}

test('one claim wins competing inserts and persists across Workerd restart and rearming', async () => {
  const persist = await mkdtemp(join(tmpdir(), 'd82-worker-claim-'));
  const claim = { key, ...openWindow() };
  try {
    await withClaims(persist, async createClaim => {
      const results = await Promise.all(Array.from({ length: 8 }, () => createClaim(claim)));
      assert.deepEqual(results.sort(), ['created', ...Array(7).fill('exists')]);
    });
    await withClaims(persist, async createClaim => {
      const rearmed = { ...claim, expiresAt: claim.expiresAt + 60_000 };
      assert.equal(await createClaim(rearmed), 'exists');
      for (const otherKey of [
        'batch-copy/other-batch/workers/fixture-service/staging',
        'batch-copy/fixture-batch/workers/other-service/staging',
        'batch-copy/fixture-batch/workers/fixture-service/production',
      ]) {
        assert.equal(await createClaim({ ...rearmed, key: otherKey }), 'created');
      }
    });
  } finally {
    await rm(persist, { recursive: true, force: true });
  }
});

test('SQLite refuses early and expired claims even when the admission caller sees an open window', async () => {
  const scope = { runtime: 'workers', service: 'fixture-service', environment: 'staging' };
  const manifest = createManifest([
    {
      ...scope,
      source: 'FIXTURE_SOURCE',
      destination: '/migration-temp/workers/fixture-service/FIXTURE_SOURCE',
    },
  ]);
  await withClaims(false, async createClaim => {
    let workCalls = 0;
    const admit = (notBefore, expiresAt) =>
      runRuntimeAdmission({
        manifest,
        batch: { id: 'fixture-batch', scope },
        attestation: { batchId: 'fixture-batch', scope },
        activation: { armed: true, notBefore, expiresAt },
        scheduledAt: notBefore,
        now: () => notBefore,
        createClaim,
        run: async () => {
          workCalls++;
        },
      });
    const now = Date.now();
    assert.equal(await admit(now + 60_000, now + 120_000), 'claim_unconfirmed');
    assert.equal(await admit(now - 120_000, now - 60_000), 'claim_unconfirmed');
    assert.equal(workCalls, 0);
    assert.equal(await admit(now - 60_000, now + 60_000), 'completed');
    assert.equal(await admit(now - 60_000, now + 60_000), 'already_claimed');
    assert.equal(workCalls, 1);
  });
});

test('a misrouted or non-Worker claim cannot consume a key', async () => {
  await withClaims(false, async (createClaim, claims) => {
    const claim = { key, ...openWindow() };
    const otherKey = 'batch-copy/fixture-batch/workers/other-service/staging';
    assert.equal(await claims.getByName(otherKey).createClaim(claim), 'refused');
    assert.equal(
      await createClaim({
        ...claim,
        key: 'batch-copy/fixture-batch/vercel/fixture-service/staging',
      }),
      'refused'
    );
    assert.equal(await createClaim(claim), 'created');
    assert.equal(await createClaim({ ...claim, key: otherKey }), 'created');
  });
});
