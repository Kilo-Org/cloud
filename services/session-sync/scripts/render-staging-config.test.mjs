import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parse } from 'jsonc-parser';

const root = fileURLToPath(new URL('..', import.meta.url));

for (const [cachingDisabled, utsFeedIsolated, error] of [
  [undefined, undefined, /caching disabled/],
  [false, undefined, /caching disabled/],
  [true, undefined, null],
  [true, false, null],
  [true, true, null],
  [true, 'true', /utsFeedIsolated must be a boolean/],
]) {
  test(`renders only verified staging bindings (cache disabled: ${String(cachingDisabled)}, isolated feed: ${JSON.stringify(utsFeedIsolated)})`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'session-sync-renderer-'));
    try {
      mkdirSync(join(directory, 'scripts'));
      copyFileSync(
        join(root, 'scripts/render-staging-config.mjs'),
        join(directory, 'scripts/render-staging-config.mjs')
      );
      copyFileSync(join(root, 'wrangler.jsonc'), join(directory, 'wrangler.jsonc'));
      symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'));
      if (cachingDisabled === true) {
        // Production settings must not change how staging reads secrets or admits user bearers.
        const sourcePath = join(directory, 'wrangler.jsonc');
        const source = parse(readFileSync(sourcePath, 'utf8'));
        source.vars = {
          ...source.vars,
        };
        source.services.push({
          binding: 'UTS_FEED',
          service: 'uts-feed',
          entrypoint: 'FeedReader',
        });
        writeFileSync(sourcePath, JSON.stringify(source));
      }
      const manifest = {
        accountID: '0123456789abcdef0123456789abcdef',
        hyperdriveID: '123456789abcdef0123456789abcdef0',
        secretsStoreID: '23456789abcdef0123456789abcdef01',
        bucketName: 'session-sync-staging',
        verification: {
          hyperdriveDedicatedNonproduction: true,
          databaseSyntheticOnly: true,
          hyperdriveCachingDisabled: cachingDisabled,
          r2DedicatedAndPrivate: true,
          independentSigningSecrets: true,
          utsFeedIsolated,
          evidence: 'Synthetic offline renderer test; no real resources.',
        },
      };
      const manifestPath = join(directory, 'resources.json');
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const result = spawnSync(
        process.execPath,
        [join(directory, 'scripts/render-staging-config.mjs'), manifestPath],
        { encoding: 'utf8' }
      );
      assert.equal(result.status, error ? 1 : 0, result.stderr);
      if (!error) {
        const config = JSON.parse(
          readFileSync(join(directory, '.wrangler/wrangler.staging.json'), 'utf8')
        );
        assert.deepEqual(config.hyperdrive, [{ binding: 'HYPERDRIVE', id: manifest.hyperdriveID }]);
        assert.equal(config.vars.ENVIRONMENT, 'staging');
        assert.equal(config.vars.USER_BEARER_ACCEPT, undefined);
        assert.equal(config.account_id, manifest.accountID);
        assert.deepEqual(config.r2_buckets, [
          { binding: 'SESSION_SYNC_R2', bucket_name: manifest.bucketName },
        ]);
        assert.ok(
          config.secrets_store_secrets.every(
            binding => binding.store_id === manifest.secretsStoreID
          )
        );
        // Staging reads the geo key through its own direct binding, so the renderer must bind it.
        assert.deepEqual(config.secrets_store_secrets.map(binding => binding.binding).sort(), [
          'CLIENT_GEO_HASH_KEY',
          'INTERNAL_API_SECRET_PROD',
          'NEXTAUTH_SECRET',
          'SESSION_SYNC_SECRET',
        ]);
        assert.equal(config.env, undefined);
        assert.equal(config.routes, undefined);
        assert.equal(config.vars.USER_TENANT_SESSIONS, '10000');
        assert.equal(
          config.ratelimits.find(binding => binding.name === 'USER_DATA_BLOCK_LIMITER').simple
            .limit,
          120
        );
        assert.equal(new Set(config.ratelimits.map(binding => binding.namespace_id)).size, 5);
        assert.deepEqual(
          config.durable_objects.bindings.map(binding => binding.class_name),
          [
            'SessionSyncDO',
            'SessionSyncTenantDO',
            'SessionRelayDO',
            'SessionPresenceDO',
            'SessionNotificationsDO',
          ]
        );
        assert.deepEqual(config.migrations.at(-1), {
          tag: 'v4',
          new_sqlite_classes: ['SessionNotificationsDO'],
        });
        // The source selector no longer exists; the staging Worker binds no STS.
        assert.equal(config.vars.SECRETS_SOURCE, undefined);
        assert.equal(config.vars.SECRETS_COMPARE_ENABLED, undefined);
        assert.deepEqual(
          config.services,
          utsFeedIsolated === true
            ? [
                {
                  binding: 'UTS_FEED',
                  service: 'uts-feed-staging',
                  entrypoint: 'FeedReader',
                  props: { caller: 'session-sync-staging' },
                },
              ]
            : undefined
        );
      } else {
        assert.match(result.stderr, error);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
