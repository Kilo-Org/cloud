import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { workerExportSources } from './worker-export-rows.mjs';

// D82 activation for the reviewed Worker exporter. The exporter, its row table and the overlay
// renderer are already on main and do nothing until an operator arms one Worker. This module owns
// the two decisions the dispatch makes before any Wrangler call: the reviewed Worker list (one
// entry per row-table service) and the deploy command each mode sends.

export const OVERLAY_CONFIG = 'wrangler.worker-export.jsonc';
export const RUNTIME_CONFIG = 'wrangler.runtime-generated.json';
const CLOUD_AGENT_SERVICE = 'cloud-agent-next';
const MAX_WINDOW_MS = 3 * 60 * 60 * 1000;
const BATCH_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The 13 Workers whose committed cron handler calls the reviewed exporter. `folder` is the
 * deployable directory; `config` is the committed Wrangler config the overlay is rendered from.
 * Cloud Agent deploys a runtime-generated config instead of `wrangler.jsonc`.
 * @type {ReadonlyArray<{ service: string, folder: string, config: string }>}
 */
export const EXPORT_WORKERS = Object.freeze([
  {
    service: 'kilo-code-review-worker',
    folder: 'services/code-review-infra',
    config: 'wrangler.jsonc',
  },
  { service: 'session-sync', folder: 'services/session-sync', config: 'wrangler.jsonc' },
  {
    service: 'user-data-export',
    folder: 'services/user-data-export',
    config: 'wrangler.jsonc',
  },
  {
    service: 'kilo-ai-attribution',
    folder: 'services/ai-attribution',
    config: 'wrangler.jsonc',
  },
  { service: 'auto-routing', folder: 'services/auto-routing', config: 'wrangler.jsonc' },
  {
    service: 'auto-routing-benchmark',
    folder: 'services/auto-routing-benchmark',
    config: 'wrangler.jsonc',
  },
  {
    service: 'kiloclaw-billing',
    folder: 'services/kiloclaw-billing',
    config: 'wrangler.jsonc',
  },
  { service: 'cloudflare-scim-sync', folder: 'services/scim-sync', config: 'wrangler.jsonc' },
  {
    service: 'git-token-service',
    folder: 'services/git-token-service',
    config: 'wrangler.jsonc',
  },
  { service: 'kilo-chat', folder: 'services/kilo-chat', config: 'wrangler.jsonc' },
  { service: 'session-ingest', folder: 'services/session-ingest', config: 'wrangler.jsonc' },
  {
    service: 'cloud-agent-next',
    folder: 'services/cloud-agent-next',
    config: RUNTIME_CONFIG,
  },
  { service: 'kilo-ops', folder: 'services/kilo-ops', config: 'wrangler.jsonc' },
]);

/** The dispatch matrix: one job per reviewed Worker, in the row table's order. */
export function exportMatrix() {
  return {
    include: EXPORT_WORKERS.map(worker => ({
      ...worker,
      cloud_agent: worker.service === CLOUD_AGENT_SERVICE,
    })),
  };
}

/**
 * The activation window both the overlay and the exporter read. The renderer enforces the same
 * three-hour bound; refusing here keeps an unusable window from deploying anything.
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
 * `export` deploys the rendered overlay; `clean` deploys the committed config with no overlay, so
 * the exporter's cron, pins and Durable Object binding disappear with it. Cloud Agent keeps the
 * prebuilt entry and the runtime arguments the ordinary deploy uses.
 */
export function deployCommand({ mode, service, runtimeCommand = '' }) {
  if (mode !== 'export' && mode !== 'clean') throw new Error('Invalid deploy mode');
  if (typeof service !== 'string' || !workerExportSources(service)) {
    throw new Error('Unreviewed Worker');
  }
  const base = runtimeCommand || 'deploy';
  let selected;
  if (mode === 'clean') {
    if (base.includes(OVERLAY_CONFIG)) {
      throw new Error('Clean deploy cannot select the overlay');
    }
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

/** Every reviewed source per Worker, for the runbook's names-only comparison. */
export function expectedRows() {
  return EXPORT_WORKERS.flatMap(({ service }) =>
    Object.keys(workerExportSources(service)).map(source => ({ service, source }))
  );
}

function output(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  console.log(`${name}=${value}`);
}

function plan() {
  const mode = process.env.MODE;
  const matrix = JSON.stringify(exportMatrix());
  if (mode === 'clean') {
    output('matrix', matrix);
    output('batch_id', '');
    output('not_before', '');
    output('expires_at', '');
    return;
  }
  const window = activationWindow({
    batchId: process.env.BATCH_ID ?? '',
    startUtc: process.env.START_UTC ?? '',
    windowMinutes: Number(process.env.WINDOW_MINUTES),
  });
  output('matrix', matrix);
  output('batch_id', window.batchId);
  output('not_before', window.notBefore);
  output('expires_at', window.expiresAt);
}

function command() {
  output(
    'command',
    deployCommand({
      mode: process.env.MODE,
      service: process.env.SERVICE,
      runtimeCommand: process.env.RUNTIME_COMMAND ?? '',
    })
  );
}

function main(args) {
  const [operation] = args;
  try {
    if (operation === '--plan') plan();
    else if (operation === '--command') command();
    else if (operation === '--expected') {
      for (const { service, source } of expectedRows()) console.log(`${service}\t${source}`);
    } else {
      console.error('Usage: export-activation.mjs --plan | --command | --expected');
      return 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Refused');
    return 1;
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
