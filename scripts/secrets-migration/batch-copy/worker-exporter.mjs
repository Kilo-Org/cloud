import { EXPORT_ROOT, SECRET_NAME, exportSecret } from './infisical-writer.mjs';

// Temporary export of a Worker's own secrets into Infisical. A Worker carries the hook in its
// committed scheduled handler and does nothing until the operator arms it: two secret bindings
// (the writer token and a names manifest with the window end) added to the deployed version, and
// one export cron. Each tick inside the window copies at most ROWS_PER_TICK manifest names with
// exportSecret and logs one names-only receipt. Repeated ticks are safe: an existing equal copy
// reports `exists_equal`.

// Every 5 minutes for the whole hour. Each script gets one of five minute offsets so the
// exporters do not all call Infisical in the same minute.
export const EXPORT_CRONS = Object.freeze([0, 1, 2, 3, 4].map(offset => `${offset}-59/5 * * * *`));
export const RECEIPT_MARKER = 'step1-export-receipt';
export const TOKEN_BINDING = 'MIGRATION_EXPORT_TOKEN';
export const MANIFEST_BINDING = 'MIGRATION_EXPORT_MANIFEST';
/** Both must be bound for the hook to act; the export adds and removes exactly these. */
export const EXPORT_BINDINGS = Object.freeze([TOKEN_BINDING, MANIFEST_BINDING]);
/** Rows one tick reads and writes at most: two Infisical requests (create, readback) each. */
export const ROWS_PER_TICK = 40;
export const MAX_WINDOW_MS = 3 * 60 * 60 * 1000;
const TICK_MS = 5 * 60 * 1000;
const MANIFEST_KEYS = ['service', 'batchId', 'folder', 'names', 'expiresAt'];
const EQUAL = new Set(['created_equal', 'exists_equal']);
const BATCH_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WORKER_FOLDER = /^workers\/[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_SOURCES = 256;

// Rows this isolate already read back equal, with that outcome. Later ticks in the same isolate
// skip them and repeat the remembered outcome in their receipt.
const confirmed = new Map();

function ownData(record, name) {
  return Object.getOwnPropertyDescriptor(record, name)?.value;
}

function parseManifest(text) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    // Never relay a parser error that can quote its input.
    return;
  }
  if (
    manifest === null ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    Object.keys(manifest).length !== MANIFEST_KEYS.length ||
    !MANIFEST_KEYS.every(key => Object.hasOwn(manifest, key))
  ) {
    return;
  }
  return manifest;
}

function validNames(names) {
  return (
    Array.isArray(names) &&
    names.length > 0 &&
    names.length <= MAX_SOURCES &&
    new Set(names).size === names.length &&
    names.every(
      name => typeof name === 'string' && SECRET_NAME.test(name) && !EXPORT_BINDINGS.includes(name)
    )
  );
}

/** The manifest and window this tick may act on, or the refusal outcome. */
function admit(controller, env, service, folderPattern) {
  const token = ownData(env, TOKEN_BINDING);
  const text = ownData(env, MANIFEST_BINDING);
  // Armed only while both bindings exist; arming adds them one after the other.
  if (typeof token !== 'string' || token.length === 0 || typeof text !== 'string') {
    return { outcome: 'unarmed' };
  }
  const manifest = parseManifest(text);
  if (
    !manifest ||
    manifest.service !== service ||
    typeof manifest.batchId !== 'string' ||
    !BATCH_ID.test(manifest.batchId) ||
    typeof manifest.folder !== 'string' ||
    !folderPattern(manifest.folder) ||
    !validNames(manifest.names) ||
    !Number.isSafeInteger(manifest.expiresAt)
  ) {
    return { outcome: 'invalid_manifest' };
  }
  const { batchId, folder, names, expiresAt } = manifest;
  // The window ends at expiresAt and never spans more than three hours from any moment inside it.
  const open = time => time < expiresAt && expiresAt - time <= MAX_WINDOW_MS;
  const inWindow = () => open(Date.now());
  const scheduled = controller.scheduledTime;
  if (!Number.isSafeInteger(scheduled) || !open(scheduled) || !inWindow()) {
    return { outcome: 'outside_window', batchId };
  }
  return { batchId, folder, names, token, inWindow, scheduled };
}

/**
 * The rows of this tick: at most ROWS_PER_TICK names not yet confirmed in this isolate, starting
 * at an offset that advances by ROWS_PER_TICK every tick, so fresh isolates cover every name too.
 */
function tickRows(names, scheduled, isConfirmed) {
  const start = (Math.floor(scheduled / TICK_MS) * ROWS_PER_TICK) % names.length;
  return [...names.slice(start), ...names.slice(0, start)]
    .filter(name => !isConfirmed(name))
    .slice(0, ROWS_PER_TICK);
}

async function exportTick(controller, env, service, folderPattern, readValue, fetchImpl) {
  const admitted = admit(controller, env, service, folderPattern);
  if (admitted.outcome) return admitted;
  const { batchId, folder, names, token, inWindow, scheduled } = admitted;
  const key = name => `${batchId}\n${folder}\n${name}`;
  // No request starts after the cutoff, retries included, and no retry waits past it; the writer
  // reports such a row `failed`.
  const send = fetchImpl ?? ((url, init) => fetch(url, init));
  const bounded = (url, init) => {
    if (!inWindow()) return Promise.reject(new Error('Export window closed'));
    return send(url, init);
  };
  const sleep = ms =>
    inWindow() ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve();
  const outcomes = new Map();
  for (const name of tickRows(names, scheduled, name => confirmed.has(key(name)))) {
    let value;
    try {
      value = inWindow() ? await readValue(ownData(env, name)) : undefined;
    } catch {
      value = undefined;
    }
    const outcome =
      typeof value === 'string' && inWindow()
        ? await exportSecret({
            name,
            secretPath: `${EXPORT_ROOT}/${folder}`,
            value,
            accessToken: token,
            fetchImpl: bounded,
            sleep,
          })
        : 'failed';
    if (EQUAL.has(outcome)) confirmed.set(key(name), outcome);
    outcomes.set(name, outcome);
  }
  const rows = {};
  for (const name of names) {
    const outcome = outcomes.get(name) ?? confirmed.get(key(name));
    if (outcome) rows[name] = outcome;
  }
  return { outcome: 'exported', batchId, rows };
}

async function runExporter(controller, env, service, folderPattern, readValue, fetchImpl) {
  if (controller?.cron !== exportCron(service)) return { outcome: 'wrong_schedule' };
  let result;
  try {
    result = await exportTick(controller, env, service, folderPattern, readValue, fetchImpl);
  } catch {
    result = { outcome: 'work_failed' };
  }
  const receipt = { receipt: RECEIPT_MARKER, service, ...result };
  console.log(JSON.stringify(receipt));
  return receipt;
}

/** The export cron of one script: a stable minute offset from its name. */
export function exportCron(service) {
  let hash = 0;
  for (const char of service) hash = (hash * 31 + char.charCodeAt(0)) % 1_000_003;
  return EXPORT_CRONS[hash % EXPORT_CRONS.length];
}

export function isWorkerExportSchedule(controller) {
  return EXPORT_CRONS.includes(controller?.cron);
}

/** Copy the manifest's `secret_text` bindings of `service` (the Worker's own script name). */
export function runWorkerExporter(controller, env, service, fetchImpl) {
  return runExporter(
    controller,
    env,
    service,
    folder => WORKER_FOLDER.test(folder) && folder === `workers/${service}`,
    binding => (typeof binding === 'string' ? binding : undefined),
    fetchImpl
  );
}
