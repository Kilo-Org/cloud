import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { jsoncToJson } from '../../jsonc.mjs';
import { ACCOUNT_ID } from '../runtime-copy/src/core.mjs';
import { workerExportSources } from './worker-export-rows.mjs';
import { WORKER_EXPORT_CRON } from './worker-exporter.mjs';

const CONTROL_NAMES = new Set([
  'BATCH_COPY_DEPLOYMENT',
  'BATCH_COPY_ACTIVATION',
  'BATCH_COPY_CLAIMS',
  'MIGRATION_EXPORT_TOKEN',
]);
const MAX_WINDOW_MS = 3 * 60 * 60 * 1000;
const BATCH_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const OVERLAY_NAME = 'wrangler.worker-export.jsonc';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControl(value) {
  if (typeof value === 'string') return CONTROL_NAMES.has(value) || value === WORKER_EXPORT_CRON;
  if (value === null || typeof value !== 'object') return false;
  // Wrangler represents binding names as object keys, member strings and array elements.
  return Object.entries(value).some(
    ([key, member]) => CONTROL_NAMES.has(key) || hasControl(member)
  );
}

function parseConfig(text) {
  try {
    return JSON.parse(jsoncToJson(text));
  } catch {
    throw new Error('Invalid Wrangler configuration');
  }
}

// Render only top-level production. Deployment and the separate secret-text writer require
// independent rollout approval.
export function renderWorkerExportConfig(text, activation, now = Date.now()) {
  return renderParsedConfig(parseConfig(text), activation, now);
}

function renderParsedConfig(config, { batchId, notBefore, expiresAt }, now) {
  if (!isRecord(config) || !workerExportSources(config.name) || config.account_id !== ACCOUNT_ID) {
    throw new Error('Unreviewed production Worker configuration');
  }
  if (
    typeof batchId !== 'string' ||
    !BATCH_ID.test(batchId) ||
    !Number.isSafeInteger(notBefore) ||
    !Number.isSafeInteger(expiresAt) ||
    notBefore < 0 ||
    expiresAt <= notBefore ||
    expiresAt <= now ||
    expiresAt - notBefore > MAX_WINDOW_MS
  ) {
    throw new Error('Invalid worker export activation window or batch');
  }
  if (hasControl(config)) throw new Error('Worker export control already configured');

  const { name: service, vars = {}, triggers = {}, durable_objects = {} } = config;
  const { crons = [] } = triggers ?? {};
  const { bindings = [] } = durable_objects ?? {};
  if (
    !isRecord(vars) ||
    !isRecord(triggers) ||
    !isRecord(durable_objects) ||
    !Array.isArray(crons) ||
    !Array.isArray(bindings)
  ) {
    throw new Error('Invalid Wrangler binding or trigger configuration');
  }
  return `${JSON.stringify(
    {
      ...config,
      vars: {
        ...vars,
        BATCH_COPY_DEPLOYMENT: JSON.stringify({ service, environment: 'production', batchId }),
        BATCH_COPY_ACTIVATION: JSON.stringify({ batchId, notBefore, expiresAt }),
      },
      triggers: { ...triggers, crons: [...crons, WORKER_EXPORT_CRON] },
      durable_objects: {
        ...durable_objects,
        bindings: [
          ...bindings,
          {
            name: 'BATCH_COPY_CLAIMS',
            class_name: 'WorkerClaim',
            script_name: 'd82-worker-claim-production',
          },
        ],
      },
    },
    null,
    2
  )}\n`;
}

// Fixed sibling basename keeps every existing relative path relative to the original config.
// No environment selector, destination path, credentials, provider calls, or deployment action.
function main(args) {
  const [input, batchId, start, end] = args;
  if (args.length !== 4 || !/^\d+$/.test(start) || !/^\d+$/.test(end)) {
    console.error(
      'Usage: render-worker-export-config.mjs <wrangler.jsonc|wrangler.runtime-generated.json> <batch-id> <not-before-ms> <expires-at-ms>'
    );
    return 2;
  }
  try {
    const path = realpathSync(resolve(input));
    const name = basename(path);
    const generated = name === 'wrangler.runtime-generated.json';
    if (!generated && name !== 'wrangler.jsonc') throw new Error('Unexpected Wrangler config name');
    const config = parseConfig(readFileSync(path, 'utf8'));
    if (generated && config?.name !== 'cloud-agent-next') {
      throw new Error('Generated Wrangler config is only allowed for production Cloud Agent');
    }
    const overlay = renderParsedConfig(
      config,
      { batchId, notBefore: Number(start), expiresAt: Number(end) },
      Date.now()
    );
    writeFileSync(join(dirname(path), OVERLAY_NAME), overlay, { flag: 'wx', mode: 0o600 });
  } catch {
    console.error(
      'Worker export overlay refused: invalid inputs, conflicting config, or output unavailable'
    );
    return 2;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
