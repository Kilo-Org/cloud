import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { renderWorkerExportConfig } from './render-worker-export-config.mjs';
import { WORKER_EXPORT_CRON } from './worker-exporter.mjs';

const account = 'e115e769bcdd4c3d66af59d3332cb394';
const now = 1_800_000_000_000;
const activation = { batchId: 'fixture-batch', notBefore: now + 60_000, expiresAt: now + 120_000 };
const first = {
  account_id: account,
  name: 'git-token-service',
  main: 'src/index.ts',
  vars: { LOCAL_SETTING: 'fixture-setting' },
  services: [{ binding: 'SERVICE', service: 'fixture-service' }],
  secrets_store_secrets: [{ binding: 'STORE', store_id: 'fixture', secret_name: 'FIXTURE' }],
};
const second = {
  account_id: account,
  name: 'cloud-agent-next',
  main: './src/worker.ts',
  base_dir: './src',
  assets: { directory: '../fixture-assets' },
  vars: { ENVIRONMENT: 'production' },
  triggers: { crons: ['0 3 * * *', '*/20 * * * *'] },
  durable_objects: { bindings: [{ name: 'LOCAL_STATE', class_name: 'LocalState' }] },
  migrations: [{ tag: 'v1', new_sqlite_classes: ['LocalState'] }],
  routes: [{ pattern: 'fixture.invalid', custom_domain: true }],
  env: { staging: { name: 'cloud-agent-next-staging', triggers: { crons: ['0 4 * * *'] } } },
};

function render(config, window = activation) {
  const text = `${JSON.stringify(config).slice(0, -1)}, // trailing comma in JSONC\n}`;
  return JSON.parse(renderWorkerExportConfig(text, window, now));
}

test('adds only exact production controls while preserving two populated config shapes', () => {
  for (const base of [first, second]) {
    const overlay = render(base);
    assert.deepEqual(overlay, {
      ...base,
      vars: {
        ...base.vars,
        BATCH_COPY_DEPLOYMENT: JSON.stringify({
          service: base.name,
          environment: 'production',
          batchId: activation.batchId,
        }),
        BATCH_COPY_ACTIVATION: JSON.stringify(activation),
      },
      triggers: { crons: [...(base.triggers?.crons ?? []), WORKER_EXPORT_CRON] },
      durable_objects: {
        bindings: [
          ...(base.durable_objects?.bindings ?? []),
          {
            name: 'BATCH_COPY_CLAIMS',
            class_name: 'WorkerClaim',
            script_name: 'd82-worker-claim-production',
          },
        ],
      },
    });
  }
});

test('rejects unreviewed scripts, staging, and other accounts', () => {
  for (const change of [
    { name: 'unreviewed-fixture' },
    { name: 'cloud-agent-next-staging' },
    { account_id: 'fixture-other-account' },
  ]) {
    assert.throws(() => render({ ...second, ...change }), /Unreviewed production Worker/);
  }
});

test('rejects rearming, preinstalled controls and reserved names in every binding representation', () => {
  for (const config of [
    render(first),
    { ...second, triggers: { crons: [WORKER_EXPORT_CRON] } },
    { ...first, vars: { MIGRATION_EXPORT_TOKEN: 'fixture-value' } },
    { ...first, secrets: { required: ['MIGRATION_EXPORT_TOKEN'] } },
    { ...first, ai: { binding: 'BATCH_COPY_ACTIVATION' } },
    { ...second, durable_objects: { bindings: [{ name: 'BATCH_COPY_CLAIMS' }] } },
    { ...second, env: { staging: { vars: { BATCH_COPY_DEPLOYMENT: 'fixture-pin' } } } },
  ]) {
    assert.throws(() => render(config), /control already configured/);
  }
});

test('rejects invalid, expired and excessive windows and batch IDs', () => {
  for (const change of [
    { batchId: 'Wrong Batch' },
    { notBefore: `${now}` },
    { notBefore: -1 },
    { expiresAt: now },
    { notBefore: now - 1, expiresAt: now },
    { expiresAt: Number.MAX_SAFE_INTEGER },
  ]) {
    assert.throws(
      () => render(first, { ...activation, ...change }),
      /Invalid worker export activation/
    );
  }
});

test('CLI exclusively creates its fixed sibling overlay and does not print config data', () => {
  const directory = mkdtempSync(join(tmpdir(), 'd82-render-worker-export-'));
  const source = join(directory, 'wrangler.jsonc');
  const output = join(directory, 'wrangler.worker-export.jsonc');
  const renderer = fileURLToPath(new URL('./render-worker-export-config.mjs', import.meta.url));
  const start = Date.now() + 60_000;
  const args = [renderer, source, 'fixture-batch', `${start}`, `${start + 60_000}`];
  const input = JSON.stringify(second);
  try {
    writeFileSync(source, input, { flag: 'wx' });
    const firstRun = spawnSync(process.execPath, args, { encoding: 'utf8', env: {} });
    assert.equal(firstRun.status, 0, firstRun.stderr);
    assert.equal(firstRun.stdout, '');
    const overlay = readFileSync(output, 'utf8');
    assert.equal(JSON.parse(overlay).main, second.main);
    assert.equal(readFileSync(source, 'utf8'), input);

    const repeat = spawnSync(process.execPath, args, { encoding: 'utf8', env: {} });
    assert.equal(repeat.status, 2);
    assert.equal(repeat.stdout, '');
    assert.equal(readFileSync(output, 'utf8'), overlay);
  } finally {
    rmSync(output, { force: true });
    rmSync(source, { force: true });
    rmdirSync(directory);
  }
});

test('CLI accepts the generated basename only for the exact production Cloud Agent config', () => {
  const directory = mkdtempSync(join(tmpdir(), 'd82-render-cloud-agent-'));
  const source = join(directory, 'wrangler.runtime-generated.json');
  const output = join(directory, 'wrangler.worker-export.jsonc');
  const renderer = fileURLToPath(new URL('./render-worker-export-config.mjs', import.meta.url));
  const start = Date.now() + 60_000;
  const args = [renderer, source, 'fixture-batch', `${start}`, `${start + 60_000}`];
  try {
    for (const config of [
      first,
      { ...second, name: 'cloud-agent-next-staging' },
      { ...second, account_id: 'fixture-other-account' },
    ]) {
      writeFileSync(source, JSON.stringify(config));
      assert.equal(spawnSync(process.execPath, args, { env: {} }).status, 2);
      assert.throws(() => readFileSync(output), { code: 'ENOENT' });
    }
    const config = { ...second, main: './generated/worker.mjs' };
    writeFileSync(source, JSON.stringify(config));
    const run = spawnSync(process.execPath, args, { encoding: 'utf8', env: {} });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, '');
    assert.equal(JSON.parse(readFileSync(output, 'utf8')).main, config.main);
  } finally {
    rmSync(output, { force: true });
    rmSync(source, { force: true });
    rmdirSync(directory);
  }
});
