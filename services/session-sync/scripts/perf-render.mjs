import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { limiterConfig } from './perf-common.mjs';
import {
  assertDedicatedResources,
  assertManifestIdentity,
  assertRequiredStagingSecretBindings,
} from './perf-identity.mjs';

const [file] = process.argv.slice(2);
assert(file, 'Usage: perf-render.mjs verified-resource-manifest.json');
const manifest = JSON.parse(readFileSync(file, 'utf8'));
assertManifestIdentity(manifest);
assertDedicatedResources(manifest);
assert.equal(manifest.secrets.length, 3);
assert.equal(new Set(manifest.secrets.map(row => row.name)).size, 3);
assertRequiredStagingSecretBindings(manifest.secrets.map(row => row.binding));
const packageDir = fileURLToPath(new URL('..', import.meta.url));
const errors = [];
const source = parse(readFileSync(join(packageDir, 'wrangler.jsonc'), 'utf8'), errors, {
  allowTrailingComma: true,
});
assert.equal(errors.length, 0);
const config = {
  name: manifest.workerName,
  account_id: manifest.accountID,
  main: join(packageDir, 'src/index.ts'),
  compatibility_date: source.compatibility_date,
  compatibility_flags: source.compatibility_flags,
  rules: source.rules,
  migrations: source.migrations,
  workers_dev: true,
  preview_urls: false,
  logpush: true,
  observability: { enabled: false },
  vars: {
    ENVIRONMENT: 'staging',
  },
  ratelimits: limiterConfig(manifest.runID),
  analytics_engine_datasets: [
    {
      binding: 'SESSION_SYNC_METRICS',
      dataset: `session_sync_${manifest.runID.replaceAll('-', '_')}_loadtest_metrics`,
    },
  ],
  durable_objects: {
    bindings: source.durable_objects.bindings.map(({ name, class_name }) => ({ name, class_name })),
  },
  hyperdrive: [{ binding: 'HYPERDRIVE', id: manifest.hyperdriveID }],
  r2_buckets: [{ binding: 'SESSION_SYNC_R2', bucket_name: manifest.r2Bucket }],
  secrets_store_secrets: manifest.secrets.map(row => ({
    binding: row.binding,
    secret_name: row.name,
    store_id: manifest.secretsStoreID,
  })),
};
mkdirSync(dirname(manifest.configFile), { recursive: true });
writeFileSync(manifest.configFile, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
console.log('Dedicated run config rendered; no resources created or deployed.');
