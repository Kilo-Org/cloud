import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { jsoncToJson } from '../../jsonc.mjs';
import { ACCOUNT_ID } from '../runtime-copy/src/core.mjs';
import { cloudflareApi, readScripts } from './cloudflare-api.mjs';
import {
  RUNTIME_CONFIG,
  classifyScripts,
  exportWorker,
  storeSources,
  workerSources,
} from './export-coverage.mjs';
import { waitForReceipt } from './export-receipts.mjs';
import { EXPORT_ROOT, createFolders } from './infisical-writer.mjs';
import {
  OVERLAY_CONFIG,
  STORE_EXPORTER_CONFIG,
  renderStoreExporterConfig,
  renderWorkerExportConfig,
} from './render-worker-export-config.mjs';
import { STORE_EXPORTER } from './worker-exporter.mjs';

// Every decision the step 1 Cloudflare export workflow makes, one operation per step. Provider
// reads are names-only and stay in this process: the public job log gets counts, the outcome of
// every name that needs another route, and excluded names. `--show-names` (operator, locally)
// also prints every exported name.

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const MAX_WINDOW_MS = 3 * 60 * 60 * 1000;
const BATCH_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CLOUD_AGENT_SERVICE = 'cloud-agent-next';
// The claim host of the first exporter design. It may exist from an earlier dispatch.
export const LEGACY_CLAIM_HOST = 'd82-worker-claim-production';
const showNames = process.argv.includes('--show-names');

/**
 * The activation window both the overlay and the exporter read; at most three hours, not yet
 * ended. The renderer and the exporter enforce the same bound.
 */
export function activationWindow({ batchId, startUtc, windowMinutes }, now = Date.now()) {
  if (typeof batchId !== 'string' || !BATCH_ID.test(batchId)) {
    throw new Error('Invalid batch id: use lowercase letters, digits and single dashes');
  }
  if (!Number.isSafeInteger(windowMinutes) || windowMinutes < 1) {
    throw new Error('Invalid window: pass whole minutes');
  }
  const windowMs = windowMinutes * 60_000;
  if (windowMs > MAX_WINDOW_MS) throw new Error('Invalid window: at most 180 minutes');
  const notBefore = startUtc ? Date.parse(startUtc) : now;
  if (!Number.isSafeInteger(notBefore) || notBefore < 0) {
    throw new Error('Invalid activation start: pass an ISO-8601 UTC timestamp');
  }
  const expiresAt = notBefore + windowMs;
  if (expiresAt <= now) throw new Error('Invalid window: it already ended');
  return { batchId, notBefore, expiresAt };
}

/**
 * `export` deploys the rendered overlay; `clean` deploys the committed config, so the export
 * cron and pins disappear with it. Cloud Agent keeps the prebuilt entry and the runtime arguments
 * the ordinary deploy uses.
 */
export function deployCommand({ mode, service, runtimeCommand = '' }) {
  if (mode !== 'export' && mode !== 'clean') throw new Error('Invalid deploy mode');
  if (!exportWorker(service)) throw new Error('Not a hooked Worker');
  const base = runtimeCommand || 'deploy';
  let selected;
  if (mode === 'clean') {
    if (base.includes(OVERLAY_CONFIG)) throw new Error('Clean deploy cannot select the overlay');
    selected = base;
  } else {
    selected = base.includes(RUNTIME_CONFIG)
      ? base.replace(RUNTIME_CONFIG, OVERLAY_CONFIG)
      : `${base} --config ${OVERLAY_CONFIG}`;
  }
  return service === CLOUD_AGENT_SERVICE
    ? `${selected} dist/worker/index.js --no-bundle --upload-source-maps`
    : selected;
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

async function workerPlan(api, service) {
  const secrets = await api.secrets(service);
  if (secrets === undefined) throw new Error(`${service} is not deployed`);
  return workerSources(service, secrets);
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

function api() {
  return cloudflareApi({ token: env('CLOUDFLARE_API_TOKEN') });
}

function activationFromEnv() {
  return {
    batchId: env('BATCH_ID'),
    notBefore: Number(env('NOT_BEFORE')),
    expiresAt: Number(env('EXPIRES_AT')),
  };
}

const named = (entries, label) =>
  entries.map(entry => `  ${entry.script ?? entry.name}\t${label(entry)}`);

async function plan() {
  const mode = env('MODE');
  if (mode !== 'export' && mode !== 'clean') throw new Error('Invalid mode');
  const client = api();
  const scripts = await readScripts(client);
  const coverage = classifyScripts(scripts, repoWorkerNames());
  const lines = [`## Cloudflare secret export plan (${mode})`, ''];

  const matrixOf = entries => ({
    include: entries.map(({ script }) => ({
      ...exportWorker(script),
      cloud_agent: script === CLOUD_AGENT_SERVICE,
    })),
  });

  if (mode === 'clean') {
    const clean = coverage.hooked.filter(entry => entry.controls);
    output('workers', JSON.stringify(matrixOf(clean)));
    output('workers_count', clean.length);
    lines.push(`Hooked Workers still carrying export pins or the writer token: ${clean.length}`);
    lines.push(...clean.map(({ script }) => `  ${script}`));
    summary(lines);
    return;
  }

  const window = activationWindow({
    batchId: env('BATCH_ID'),
    startUtc: process.env.START_UTC ?? '',
    windowMinutes: Number(env('WINDOW_MINUTES')),
  });
  const exported = coverage.hooked.filter(entry => entry.names.length > 0);
  const store = await storePlan(client, scripts);
  const folders = [
    ...exported.map(({ script }) => `${EXPORT_ROOT}/workers/${script}`),
    `${EXPORT_ROOT}/secrets-store/${store.storeId}`,
  ];
  output('workers', JSON.stringify(matrixOf(exported)));
  output('workers_count', exported.length);
  output('folders', JSON.stringify(folders));
  output('batch_id', window.batchId);
  output('not_before', window.notBefore);
  output('expires_at', window.expiresAt);

  const count = list => list.reduce((sum, entry) => sum + entry.names.length, 0);
  lines.push(
    `Hooked Workers to export: ${exported.length} (${count(exported)} secret_text bindings)`,
    ...named(
      exported,
      ({ names, excluded }) => `${names.length} exported, ${excluded.length} excluded`
    ),
    `Secrets Store entries to export: ${store.names.length}; excluded ${store.excluded.length}; not bindable ${store.gaps.length}`,
    ...named(store.excluded, ({ reason }) => `excluded (${reason})`),
    ...named(store.gaps, ({ reason }) => `gap (${reason})`),
    `STS/UTS scripts excluded: ${coverage.excluded.length}`,
    `Production Workers of this repository without the export hook (gap): ${coverage.unhooked.length}`,
    ...named(coverage.unhooked, ({ names }) => `${names.length} secret_text not exported`),
    `Scripts this repository does not deploy that hold secret_text (gap): ${coverage.outside.length} scripts, ${count(coverage.outside)} bindings`
  );
  if (showNames) {
    for (const entry of [...exported, ...coverage.unhooked, ...coverage.outside]) {
      lines.push(`  ${entry.script}: ${entry.names.join(', ')}`);
    }
    lines.push(`  ${STORE_EXPORTER}: ${store.names.join(', ')}`);
  }
  summary(lines);
}

async function render() {
  const service = env('SERVICE');
  const config = resolve(env('CONFIG'));
  const { names } = await workerPlan(api(), service);
  if (names.length === 0) throw new Error(`${service} has no secret_text binding to export`);
  const overlay = renderWorkerExportConfig(readFileSync(config, 'utf8'), {
    ...activationFromEnv(),
    names,
  });
  writeFileSync(join(dirname(config), OVERLAY_CONFIG), overlay, { flag: 'wx', mode: 0o600 });
  console.log(`${service}: overlay pins ${names.length} names`);
}

async function renderStore() {
  const client = api();
  const store = await storePlan(client, await readScripts(client));
  if (store.names.length === 0) throw new Error('No Secrets Store entry to export');
  const config = renderStoreExporterConfig({
    storeId: store.storeId,
    ...activationFromEnv(),
    names: store.names,
  });
  writeFileSync(join(here, STORE_EXPORTER_CONFIG), config, { flag: 'wx', mode: 0o600 });
  console.log(`${STORE_EXPORTER}: binds ${store.names.length} Store entries`);
}

async function folders() {
  const results = await createFolders({
    paths: JSON.parse(env('FOLDERS')),
    accessToken: env('WRITER_TOKEN'),
  });
  for (const [path, result] of results) console.log(`${path}\t${result}`);
}

async function receipt() {
  const service = env('SERVICE');
  const client = api();
  const expected =
    service === STORE_EXPORTER
      ? await storePlan(client, await readScripts(client))
      : await workerPlan(client, service);
  const ok = await waitForReceipt({
    wrangler: resolve(env('WRANGLER')),
    service,
    batchId: env('BATCH_ID'),
    names: expected.names,
    excluded: expected.excluded,
    timeoutMs: Number(env('TIMEOUT_MINUTES')) * 60_000,
    showNames,
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
  });
  if (!ok) throw new Error(`${service}: receipt incomplete`);
}

async function removeTemporary() {
  const client = api();
  for (const name of [STORE_EXPORTER, LEGACY_CLAIM_HOST]) {
    console.log(`${name}\t${await client.deleteScript(name)}`);
  }
}

function command() {
  output(
    'command',
    deployCommand({
      mode: env('MODE'),
      service: env('SERVICE'),
      runtimeCommand: process.env.RUNTIME_COMMAND ?? '',
    })
  );
}

const OPERATIONS = {
  '--plan': plan,
  '--render': render,
  '--render-store': renderStore,
  '--folders': folders,
  '--command': command,
  '--receipt': receipt,
  '--remove-temporary': removeTemporary,
};

async function main([operation]) {
  const run = OPERATIONS[operation];
  if (!run) {
    console.error(
      `Usage: export-activation.mjs ${Object.keys(OPERATIONS).join(' | ')} [--show-names]`
    );
    return 2;
  }
  try {
    await run();
  } catch (error) {
    // Messages here name scripts, stores, paths and HTTP statuses only.
    console.error(error instanceof Error ? error.message : 'Refused');
    return 1;
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
