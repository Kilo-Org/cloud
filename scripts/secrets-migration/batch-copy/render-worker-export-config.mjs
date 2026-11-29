import { jsoncToJson } from '../../jsonc.mjs';
import { ACCOUNT_ID } from '../runtime-copy/src/core.mjs';
import { EXCLUDED_PREFIX, exportWorker } from './export-coverage.mjs';
import { SECRET_NAME } from './infisical-writer.mjs';
import {
  EXPORT_CRONS,
  PIN_NAMES,
  STORE_EXPORTER,
  TOKEN_BINDING,
  exportCron,
} from './worker-exporter.mjs';

// Pure renderers for one export Worker's overlay and clean config and for the temporary Store
// exporter. No provider call, no file write: export-activation.mjs supplies names and writes.

export const OVERLAY_CONFIG = 'wrangler.worker-export.jsonc';
export const CLEAN_CONFIG = 'wrangler.worker-clean.jsonc';
export const STORE_EXPORTER_CONFIG = 'wrangler.store-export.json';
const MAX_WINDOW_MS = 3 * 60 * 60 * 1000;
const BATCH_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STORE_ID = /^[0-9a-f]{32}$/;
const CONTROL_NAMES = new Set([...PIN_NAMES, TOKEN_BINDING]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControl(value) {
  if (typeof value === 'string') return CONTROL_NAMES.has(value) || EXPORT_CRONS.includes(value);
  if (value === null || typeof value !== 'object') return false;
  // Wrangler represents binding names as object keys, member strings and array elements.
  return Object.entries(value).some(
    ([key, member]) => CONTROL_NAMES.has(key) || hasControl(member)
  );
}

/** The committed production config of an export Worker, checked; never one carrying controls. */
export function committedConfig(text) {
  let config;
  try {
    config = JSON.parse(jsoncToJson(text));
  } catch {
    throw new Error('Invalid Wrangler configuration');
  }
  if (!isRecord(config) || !exportWorker(config.name) || config.account_id !== ACCOUNT_ID) {
    throw new Error('Not an export Worker production configuration');
  }
  if (hasControl(config)) throw new Error('Worker export control already configured');
  const { vars = {}, triggers = {} } = config;
  const crons = triggers?.crons ?? [];
  if (!isRecord(vars) || !isRecord(triggers) || !Array.isArray(crons)) {
    throw new Error('Invalid Wrangler variable or trigger configuration');
  }
  return { config, vars, triggers, crons };
}

function checkActivation({ batchId, notBefore, expiresAt, names }, now) {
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
    throw new Error('Invalid export activation window or batch');
  }
  if (
    !Array.isArray(names) ||
    names.length === 0 ||
    new Set(names).size !== names.length ||
    names.some(
      name =>
        typeof name !== 'string' ||
        !SECRET_NAME.test(name) ||
        CONTROL_NAMES.has(name) ||
        EXCLUDED_PREFIX.test(name)
    )
  ) {
    throw new Error('Invalid export source names');
  }
}

function pins(service, folder, { batchId, notBefore, expiresAt, names }) {
  return {
    BATCH_COPY_DEPLOYMENT: JSON.stringify({ service, environment: 'production', batchId }),
    BATCH_COPY_ACTIVATION: JSON.stringify({ batchId, notBefore, expiresAt }),
    BATCH_COPY_SOURCES: JSON.stringify({ folder, names }),
  };
}

const json = value => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The committed production config plus the Worker's export cron and pins. Only the top-level
 * (production) config changes; `env.*` sections stay as committed.
 */
export function renderWorkerExportConfig(text, activation, now = Date.now()) {
  const { config, vars, triggers, crons } = committedConfig(text);
  checkActivation(activation, now);
  const service = config.name;
  return json({
    ...config,
    vars: { ...vars, ...pins(service, `workers/${service}`, activation) },
    triggers: { ...triggers, crons: [...crons, exportCron(service)] },
  });
}

/**
 * The committed production config with its crons written out (`[]` when it has none). Wrangler
 * keeps a deployed cron when the config omits `triggers.crons`, so clean must state them.
 */
export function renderWorkerCleanConfig(text) {
  const { config, triggers, crons } = committedConfig(text);
  return json({ ...config, triggers: { ...triggers, crons } });
}

/** The temporary Store exporter: one Secrets Store binding per exported entry, cron only. */
export function renderStoreExporterConfig({ storeId, ...activation }, now = Date.now()) {
  if (typeof storeId !== 'string' || !STORE_ID.test(storeId)) throw new Error('Invalid store id');
  checkActivation(activation, now);
  return json({
    name: STORE_EXPORTER,
    account_id: ACCOUNT_ID,
    main: 'store-exporter-host.mjs',
    compatibility_date: '2026-11-29',
    workers_dev: false,
    preview_urls: false,
    routes: [],
    triggers: { crons: [exportCron(STORE_EXPORTER)] },
    observability: { enabled: false },
    vars: pins(STORE_EXPORTER, `secrets-store/${storeId}`, activation),
    secrets_store_secrets: activation.names.map(name => ({
      binding: name,
      store_id: storeId,
      secret_name: name,
    })),
  });
}
