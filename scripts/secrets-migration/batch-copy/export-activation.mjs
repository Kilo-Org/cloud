import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { jsoncToJson } from '../../jsonc.mjs';
import { ACCOUNT_ID } from '../runtime-copy/src/core.mjs';
import { cloudflareApi, readScripts } from './cloudflare-api.mjs';
import {
  EXPORT_WORKERS,
  carriesControls,
  classifyScripts,
  exportWorker,
  storeSources,
} from './export-coverage.mjs';
import { waitForReceipt } from './export-receipts.mjs';
import { EXPORT_ROOT, createFolders } from './infisical-writer.mjs';
import {
  CLEAN_CONFIG,
  OVERLAY_CONFIG,
  STORE_EXPORTER_CONFIG,
  committedConfig,
  renderStoreExporterConfig,
  renderWorkerCleanConfig,
  renderWorkerExportConfig,
} from './render-worker-export-config.mjs';
import { EXPORT_CRONS, STORE_EXPORTER, exportCron } from './worker-exporter.mjs';

// Every decision the step 1 Cloudflare export workflow makes, one operation per step. Provider
// reads are names-only. The plan writes one names manifest (a workflow artifact); render, folder
// creation and receipt checks read exactly that manifest. Names appear in the job log; values,
// prefixes, lengths and digests never do.

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const MAX_WINDOW_MS = 3 * 60 * 60 * 1000;
const BATCH_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// The claim host of the first exporter design. It may exist from an earlier dispatch.
export const LEGACY_CLAIM_HOST = 'd82-worker-claim-production';
// The normal production deploy. Export and clean run only on the commit it last shipped and
// never while it runs (they share its concurrency group too).
export const RELEASE_WORKFLOW = 'deploy-production.yml';
export const DEPLOY_WORKFLOWS = Object.freeze(['deploy-production.yml', 'deploy-workers.yml']);
const ACTIVE_STATUSES = ['in_progress', 'queued', 'waiting', 'pending', 'requested'];

/** The activation window: it starts now and lasts at most three hours. */
export function activationWindow({ batchId, windowMinutes }, now = Date.now()) {
  if (typeof batchId !== 'string' || !BATCH_ID.test(batchId)) {
    throw new Error('Invalid batch id: use lowercase letters, digits and single dashes');
  }
  if (!Number.isSafeInteger(windowMinutes) || windowMinutes < 1) {
    throw new Error('Invalid window: pass whole minutes');
  }
  const windowMs = windowMinutes * 60_000;
  if (windowMs > MAX_WINDOW_MS) throw new Error('Invalid window: at most 180 minutes');
  return { batchId, notBefore: now, expiresAt: now + windowMs };
}

/** Refuse unless `sha` is what production last shipped and no production deploy is running. */
export function releaseVerdict({ sha, lastReleaseSha, activeRuns }) {
  if (activeRuns > 0) throw new Error('A production deploy is queued or running; retry after it');
  if (typeof lastReleaseSha !== 'string' || lastReleaseSha !== sha) {
    throw new Error(
      `Dispatch commit ${sha} is not the last successful production deploy (${lastReleaseSha ?? 'none'})`
    );
  }
}

/** Top-level (production) and `env.*` Worker names of every committed services Wrangler config. */
export function repoWorkerNames(root = repoRoot) {
  const production = new Set();
  const other = new Set();
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || path.endsWith(join('test', 'fixtures'))) continue;
        walk(path);
      } else if (entry.name === 'wrangler.jsonc') {
        const config = JSON.parse(jsoncToJson(readFileSync(path, 'utf8')));
        if (typeof config.name === 'string') production.add(config.name);
        for (const env of Object.values(config.env ?? {})) {
          if (typeof env?.name === 'string') other.add(env.name);
        }
      }
    }
  };
  walk(join(root, 'services'));
  return { production, other };
}

/** The committed production crons of an export Worker (`[]` when its config has none). */
export function committedCrons(folder, root = repoRoot) {
  return committedConfig(readFileSync(join(root, folder, 'wrangler.jsonc'), 'utf8')).crons;
}

const sameCrons = (live, committed) =>
  live.length === committed.length &&
  [...live].sort().join('\n') === [...committed].sort().join('\n');

/** The one Secrets Store's exportable entries. Several stores are refused: decide them first. */
export async function storePlan(api, scripts) {
  const stores = await api.stores();
  if (stores.length !== 1) throw new Error(`Expected one Secrets Store, found ${stores.length}`);
  const [{ id: storeId }] = stores;
  const boundBy = new Map();
  for (const { name: script, bindings } of scripts) {
    for (const binding of bindings) {
      if (binding.type !== 'secrets_store_secret' || binding.store_id !== storeId) continue;
      const list = boundBy.get(binding.secret_name) ?? [];
      list.push(script);
      boundBy.set(binding.secret_name, list);
    }
  }
  return { storeId, ...storeSources(await api.storeSecrets(storeId), boundBy) };
}

/** Request count per tick wave: two Infisical requests (create, readback) per name. */
export function waves(entries) {
  const byCron = new Map(EXPORT_CRONS.map(cron => [cron, { scripts: 0, names: 0 }]));
  for (const { script, names } of entries) {
    const wave = byCron.get(exportCron(script));
    wave.scripts += 1;
    wave.names += names.length;
  }
  return [...byCron].map(([cron, { scripts, names }]) => ({
    cron,
    scripts,
    names,
    requests: 2 * names,
  }));
}

function output(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function summary(lines) {
  for (const line of lines) console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  }
}

function env(name) {
  const value = process.env[name];
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${name} unset`);
  return value;
}

const api = () => cloudflareApi({ token: env('CLOUDFLARE_API_TOKEN') });
const readManifest = () => JSON.parse(readFileSync(resolve(env('MANIFEST')), 'utf8'));
const matrixOf = services => ({
  include: services.map(service => ({ service, folder: exportWorker(service).folder })),
});

async function github(path) {
  const response = await fetch(`https://api.github.com/repos/${env('GITHUB_REPOSITORY')}${path}`, {
    headers: {
      authorization: `Bearer ${env('GITHUB_TOKEN')}`,
      accept: 'application/vnd.github+json',
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error(`GitHub ${path.split('?')[0]} failed (HTTP ${response.status})`);
  return response.json();
}

async function checkRelease() {
  const runs = workflow => `/actions/workflows/${workflow}/runs`;
  const last = await github(`${runs(RELEASE_WORKFLOW)}?branch=main&status=success&per_page=1`);
  let activeRuns = 0;
  for (const workflow of DEPLOY_WORKFLOWS) {
    for (const status of ACTIVE_STATUSES) {
      activeRuns +=
        (await github(`${runs(workflow)}?status=${status}&per_page=1`)).total_count ?? 0;
    }
  }
  releaseVerdict({
    sha: env('GITHUB_SHA'),
    lastReleaseSha: last.workflow_runs?.[0]?.head_sha,
    activeRuns,
  });
  console.log('Dispatch commit is the last successful production deploy; none is running');
}

async function plan() {
  const mode = env('MODE');
  if (mode !== 'export' && mode !== 'clean') throw new Error('Invalid mode');
  await checkRelease();
  const client = api();
  const scripts = await readScripts(client);
  const lines = [`## Cloudflare secret export plan (${mode})`, ''];

  if (mode === 'clean') {
    const clean = [];
    for (const { service, folder } of EXPORT_WORKERS) {
      const script = scripts.find(({ name }) => name === service);
      if (!script) continue;
      const live = (await client.schedules(service)) ?? [];
      const committed = committedCrons(folder);
      if (carriesControls(script.secrets, script.bindings) || !sameCrons(live, committed)) {
        clean.push({ service, folder, crons: committed });
      }
    }
    writeFileSync('export-manifest.json', `${JSON.stringify({ mode, workers: clean }, null, 2)}\n`);
    output('workers', JSON.stringify(matrixOf(clean.map(({ service }) => service))));
    output('workers_count', clean.length);
    lines.push(
      `Export Workers with export pins, the writer token or a cron that differs from the committed config: ${clean.length}`,
      ...clean.map(({ service }) => `  ${service}`)
    );
    summary(lines);
    return;
  }

  const window = activationWindow({
    batchId: env('BATCH_ID'),
    windowMinutes: Number(env('WINDOW_MINUTES')),
  });
  const coverage = classifyScripts(scripts, repoWorkerNames());
  const store = await storePlan(client, scripts);
  const workers = coverage.exported.map(({ script, names }) => ({
    service: script,
    folder: exportWorker(script).folder,
    cron: exportCron(script),
    names,
  }));
  const manifest = {
    mode,
    ...window,
    workers,
    store: { ...store, cron: exportCron(STORE_EXPORTER) },
    excluded: coverage.excluded,
    gaps: [...coverage.gaps, ...store.gaps.map(entry => ({ script: STORE_EXPORTER, ...entry }))],
  };
  writeFileSync('export-manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  output('workers', JSON.stringify(matrixOf(workers.map(({ service }) => service))));
  output('workers_count', workers.length);
  output('batch_id', window.batchId);

  const count = list => list.reduce((sum, entry) => sum + entry.names.length, 0);
  lines.push(
    `Export Workers: ${workers.length} (${count(workers)} secret_text names); Store entries: ${store.names.length}`,
    ...workers.map(({ service, cron, names }) => `  ${service}\t${cron}\t${names.join(', ')}`),
    `  ${STORE_EXPORTER}\t${manifest.store.cron}\t${store.names.join(', ')}`,
    'Requests per tick wave (create + readback per name, before retries):',
    ...waves([...coverage.exported, { script: STORE_EXPORTER, names: store.names }]).map(
      ({ cron, scripts: n, names, requests }) =>
        `  ${cron}\t${n} scripts\t${names} names\t~${requests} requests`
    ),
    `Excluded (${manifest.excluded.length + store.excluded.length}):`,
    ...manifest.excluded.map(({ script, name, reason }) => `  ${script}\t${name}\t${reason}`),
    ...store.excluded.map(({ name, reason }) => `  ${STORE_EXPORTER}\t${name}\t${reason}`),
    `Gaps, not exported (${manifest.gaps.length}):`,
    ...manifest.gaps.map(({ script, name, reason }) => `  ${script}\t${name}\t${reason}`),
    `Non-production scripts of this repository skipped: ${coverage.nonProduction}`
  );
  summary(lines);
}

function workerEntry(manifest, service) {
  const entry = manifest.workers.find(worker => worker.service === service);
  if (!entry) throw new Error(`${service} is not in the export manifest`);
  return entry;
}

async function render() {
  const manifest = readManifest();
  const { service, folder, names } = workerEntry(manifest, env('SERVICE'));
  const path = join(repoRoot, folder, 'wrangler.jsonc');
  const overlay = renderWorkerExportConfig(readFileSync(path, 'utf8'), {
    batchId: manifest.batchId,
    notBefore: manifest.notBefore,
    expiresAt: manifest.expiresAt,
    names,
  });
  writeFileSync(join(repoRoot, folder, OVERLAY_CONFIG), overlay, { flag: 'wx', mode: 0o600 });
  console.log(`${service}: overlay pins ${names.length} names`);
}

async function renderClean() {
  const { folder } = workerEntry(readManifest(), env('SERVICE'));
  const config = renderWorkerCleanConfig(
    readFileSync(join(repoRoot, folder, 'wrangler.jsonc'), 'utf8')
  );
  writeFileSync(join(repoRoot, folder, CLEAN_CONFIG), config, { flag: 'wx', mode: 0o600 });
}

async function renderStore() {
  const manifest = readManifest();
  const { storeId, names } = manifest.store;
  if (names.length === 0) throw new Error('No Secrets Store entry to export');
  const config = renderStoreExporterConfig({
    storeId,
    batchId: manifest.batchId,
    notBefore: manifest.notBefore,
    expiresAt: manifest.expiresAt,
    names,
  });
  writeFileSync(join(here, STORE_EXPORTER_CONFIG), config, { flag: 'wx', mode: 0o600 });
  console.log(`${STORE_EXPORTER}: binds ${names.length} Store entries`);
}

async function folders() {
  const manifest = readManifest();
  const paths = [
    ...manifest.workers.map(({ service }) => `${EXPORT_ROOT}/workers/${service}`),
    `${EXPORT_ROOT}/secrets-store/${manifest.store.storeId}`,
  ];
  const results = await createFolders({ paths, accessToken: env('WRITER_TOKEN') });
  for (const [path, result] of results) console.log(`${path}\t${result}`);
}

async function receipt() {
  const manifest = readManifest();
  const service = env('SERVICE');
  const expected = service === STORE_EXPORTER ? manifest.store : workerEntry(manifest, service);
  const excluded =
    service === STORE_EXPORTER
      ? manifest.store.excluded
      : manifest.excluded.filter(entry => entry.script === service);
  const ok = await waitForReceipt({
    wrangler: resolve(env('WRANGLER')),
    service,
    batchId: manifest.batchId,
    names: expected.names,
    excluded,
    timeoutMs: Number(env('TIMEOUT_MINUTES')) * 60_000,
    showNames: process.argv.includes('--show-names'),
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
  });
  if (!ok) throw new Error(`${service}: no complete receipt`);
}

async function verifyClean() {
  const { service, crons } = workerEntry(readManifest(), env('SERVICE'));
  const client = api();
  const [live, secrets, bindings] = await Promise.all([
    client.schedules(service),
    client.secrets(service),
    client.bindings(service),
  ]);
  if (!live || !sameCrons(live, crons)) {
    throw new Error(
      `${service}: live crons ${JSON.stringify(live)} differ from committed ${JSON.stringify(crons)}`
    );
  }
  if (carriesControls(secrets ?? [], bindings ?? [])) {
    throw new Error(`${service}: still carries an export pin or the writer token`);
  }
  console.log(`${service}: crons match the committed config; no export pin or writer token`);
}

async function removeTemporary() {
  const client = api();
  for (const name of [STORE_EXPORTER, LEGACY_CLAIM_HOST]) {
    console.log(`${name}\t${await client.deleteScript(name)}`);
  }
}

const OPERATIONS = {
  '--check-release': checkRelease,
  '--plan': plan,
  '--render': render,
  '--render-clean': renderClean,
  '--render-store': renderStore,
  '--folders': folders,
  '--receipt': receipt,
  '--verify-clean': verifyClean,
  '--remove-temporary': removeTemporary,
};

async function main([operation]) {
  const run = OPERATIONS[operation];
  if (!run) {
    console.error(`Usage: export-activation.mjs ${Object.keys(OPERATIONS).join(' | ')}`);
    return 2;
  }
  try {
    await run();
  } catch (error) {
    // Messages here name scripts, stores, paths, crons and HTTP statuses only.
    console.error(error instanceof Error ? error.message : 'Refused');
    return 1;
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
