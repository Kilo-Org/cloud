import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { jsoncToJson } from '../../jsonc.mjs';
import { ACCOUNT_ID } from '../runtime-copy/src/core.mjs';
import {
  activationWindow,
  deployCommand,
  EXPORT_WORKERS,
  exportMatrix,
  expectedRows,
  OVERLAY_CONFIG,
  RUNTIME_CONFIG,
} from './export-activation.mjs';
import { renderWorkerExportConfig } from './render-worker-export-config.mjs';
import { workerExportSources } from './worker-export-rows.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const SCRIPT = fileURLToPath(new URL('./export-activation.mjs', import.meta.url));
const START = '2026-11-29T20:00:00Z';
const NOW = Date.parse('2026-11-29T19:00:00Z');

// The reviewed per-Worker counts for the D82 batch (13 Workers, 51 names).
const REVIEWED_COUNTS = new Map([
  ['kilo-code-review-worker', 3],
  ['session-sync', 3],
  ['user-data-export', 4],
  ['kilo-ai-attribution', 2],
  ['auto-routing', 5],
  ['auto-routing-benchmark', 3],
  ['kiloclaw-billing', 3],
  ['cloudflare-scim-sync', 3],
  ['git-token-service', 10],
  ['kilo-chat', 5],
  ['session-ingest', 3],
  ['cloud-agent-next', 5],
  ['kilo-ops', 2],
]);

function configOf(folder) {
  return JSON.parse(jsoncToJson(readFileSync(join(ROOT, folder, 'wrangler.jsonc'), 'utf8')));
}

test('the dispatch list is exactly the reviewed row table, one deployable folder each', () => {
  const services = EXPORT_WORKERS.map(worker => worker.service);
  // The row table is the authority: no service may be dispatched without a reviewed row scope.
  for (const service of services) assert.ok(workerExportSources(service), `${service} has rows`);
  const rowScopes = new Set(REVIEWED_COUNTS.keys());
  assert.deepEqual([...services].sort(), [...rowScopes].sort());
  assert.equal(new Set(services).size, services.length, 'no duplicated Worker');
  assert.equal(services.length, 13);

  for (const { service, folder, config } of EXPORT_WORKERS) {
    const committed = configOf(folder);
    assert.equal(committed.name, service, `${folder} deploys ${service}`);
    assert.equal(committed.account_id, ACCOUNT_ID, `${folder} targets the reviewed account`);
    assert.equal(
      config,
      service === 'cloud-agent-next' ? RUNTIME_CONFIG : 'wrangler.jsonc',
      `${service} renders its overlay from the deployed config`
    );
  }
});

test('the matrix carries the cloud Agent marker only for cloud-agent-next', () => {
  const { include } = exportMatrix();
  assert.equal(include.length, EXPORT_WORKERS.length);
  for (const entry of include) {
    assert.equal(entry.cloud_agent, entry.service === 'cloud-agent-next');
    assert.equal(
      entry.config,
      entry.service === 'cloud-agent-next' ? RUNTIME_CONFIG : 'wrangler.jsonc'
    );
  }
});

test('every reviewed Worker config renders the reviewed overlay for a valid window', () => {
  const activation = { batchId: 'd82-check', notBefore: NOW, expiresAt: NOW + 60 * 60_000 };
  for (const { folder } of EXPORT_WORKERS) {
    const text = readFileSync(join(ROOT, folder, 'wrangler.jsonc'), 'utf8');
    const overlay = JSON.parse(renderWorkerExportConfig(text, activation, NOW));
    assert.equal(overlay.vars.BATCH_COPY_ACTIVATION, JSON.stringify(activation));
    assert.ok(
      overlay.durable_objects.bindings.some(binding => binding.name === 'BATCH_COPY_CLAIMS')
    );
  }
});

test('the reviewed counts match the activation table', () => {
  const rows = expectedRows();
  assert.equal(rows.length, 51);
  const counts = new Map();
  for (const { service } of rows) counts.set(service, (counts.get(service) ?? 0) + 1);
  assert.deepEqual(counts, REVIEWED_COUNTS);
  for (const { service, source } of rows) {
    assert.equal(workerExportSources(service)[source] !== undefined, true, `${service}/${source}`);
  }
});

test('the activation window keeps the renderer bounds', () => {
  assert.deepEqual(activationWindow({ batchId: 'd82-a', startUtc: '', windowMinutes: 60 }, NOW), {
    batchId: 'd82-a',
    notBefore: NOW,
    expiresAt: NOW + 60 * 60_000,
  });
  assert.equal(
    activationWindow({ batchId: 'd82-a', startUtc: START, windowMinutes: 180 }, NOW).expiresAt,
    Date.parse('2026-11-29T23:00:00Z')
  );
  assert.throws(() => activationWindow({ batchId: 'D82 A', windowMinutes: 60 }, NOW), /batch id/);
  assert.throws(() => activationWindow({ batchId: 'd82-a', windowMinutes: 181 }, NOW), /180/);
  assert.throws(() => activationWindow({ batchId: 'd82-a', windowMinutes: 1.5 }, NOW), /whole/);
  assert.throws(
    () => activationWindow({ batchId: 'd82-a', startUtc: 'not-a-date', windowMinutes: 60 }, NOW),
    /start/
  );
  assert.throws(
    () =>
      activationWindow(
        {
          batchId: 'd82-a',
          startUtc: new Date(NOW - 2 * 60 * 60_000).toISOString(),
          windowMinutes: 60,
        },
        NOW
      ),
    /ended/
  );
});

test('only export mode selects the overlay, and clean drops it', () => {
  assert.equal(
    deployCommand({ mode: 'export', service: 'kilo-chat' }),
    `deploy --config ${OVERLAY_CONFIG}`
  );
  assert.equal(deployCommand({ mode: 'clean', service: 'kilo-chat' }), 'deploy');
  assert.equal(
    deployCommand({
      mode: 'export',
      service: 'cloud-agent-next',
      runtimeCommand: `deploy --config ${RUNTIME_CONFIG}`,
    }),
    `deploy --config ${OVERLAY_CONFIG} dist/worker/index.js --no-bundle --upload-source-maps`
  );
  assert.equal(
    deployCommand({
      mode: 'clean',
      service: 'cloud-agent-next',
      runtimeCommand: `deploy --config ${RUNTIME_CONFIG}`,
    }),
    `deploy --config ${RUNTIME_CONFIG} dist/worker/index.js --no-bundle --upload-source-maps`
  );
  assert.equal(
    deployCommand({ mode: 'export', service: 'cloud-agent-next' }),
    `deploy --config ${OVERLAY_CONFIG} dist/worker/index.js --no-bundle --upload-source-maps`
  );
  assert.throws(() => deployCommand({ mode: 'off', service: 'kilo-chat' }), /mode/);
  assert.throws(() => deployCommand({ mode: 'export', service: 'unreviewed' }), /Unreviewed/);
  assert.throws(
    () =>
      deployCommand({
        mode: 'clean',
        service: 'kilo-chat',
        runtimeCommand: `deploy --config ${OVERLAY_CONFIG}`,
      }),
    /Clean/
  );
});

test('the CLI writes the plan and command outputs the workflow reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'd82-activation-'));
  try {
    const output = join(dir, 'github-output');
    const run = (args, env) =>
      spawnSync(process.execPath, [SCRIPT, ...args], {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_OUTPUT: output, ...env },
      });

    const start = new Date(Date.now() + 5 * 60_000).toISOString();
    const plan = run(['--plan'], {
      MODE: 'export',
      BATCH_ID: 'd82-a',
      START_UTC: start,
      WINDOW_MINUTES: '120',
    });
    assert.equal(plan.status, 0, plan.stderr);
    const written = readFileSync(output, 'utf8');
    assert.match(written, /^matrix=\{"include":\[/m);
    assert.match(written, /^batch_id=d82-a$/m);
    assert.match(written, new RegExp(`^not_before=${Date.parse(start)}$`, 'm'));
    assert.match(written, new RegExp(`^expires_at=${Date.parse(start) + 120 * 60_000}$`, 'm'));

    rmSync(output);
    const clean = run(['--plan'], { MODE: 'clean' });
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(readFileSync(output, 'utf8'), /^not_before=$/m);

    rmSync(output);
    const refused = run(['--plan'], { MODE: 'export', BATCH_ID: 'BAD ID', WINDOW_MINUTES: '60' });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /batch id/);

    const command = run(['--command'], {
      MODE: 'clean',
      SERVICE: 'kilo-ops',
      RUNTIME_COMMAND: '',
    });
    assert.equal(command.status, 0, command.stderr);
    assert.match(readFileSync(output, 'utf8'), /^command=deploy$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
