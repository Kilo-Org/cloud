import { EXPORT_ROOT, SECRET_NAME, exportSecret } from './infisical-writer.mjs';

// Temporary export of a Worker's own secrets into Infisical. A Worker carries the hook in its
// committed scheduled handler and does nothing until the export workflow deploys the overlay:
// its export cron, three pins (deployment, activation window, source list) and the writer token
// binding. Each tick inside the window copies every pinned name with exportSecret and logs one
// names-only receipt. Repeated ticks are safe: an existing equal copy reports `exists_equal`.

// Every 5 minutes for the whole hour. Each script gets one of five minute offsets so the
// exporters do not all call Infisical in the same minute.
export const EXPORT_CRONS = Object.freeze([0, 1, 2, 3, 4].map(offset => `${offset}-59/5 * * * *`));
export const RECEIPT_MARKER = 'step1-export-receipt';
export const TOKEN_BINDING = 'MIGRATION_EXPORT_TOKEN';
export const STORE_EXPORTER = 'step1-secrets-store-export';
export const PIN_NAMES = Object.freeze([
  'BATCH_COPY_DEPLOYMENT',
  'BATCH_COPY_ACTIVATION',
  'BATCH_COPY_SOURCES',
]);
const BATCH_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WORKER_FOLDER = /^workers\/[a-z0-9][a-z0-9-]{0,62}$/;
const STORE_FOLDER = /^secrets-store\/[0-9a-f]{32}$/;
const MAX_WINDOW_MS = 3 * 60 * 60 * 1000;
const MAX_SOURCES = 256;

function ownData(record, name) {
  return Object.getOwnPropertyDescriptor(record, name)?.value;
}

function parsePin(env, name, keys) {
  const text = ownData(env, name);
  if (typeof text !== 'string') return;
  let pin;
  try {
    pin = JSON.parse(text);
  } catch {
    // Never relay a parser error that can quote its input.
    return;
  }
  if (
    pin === null ||
    typeof pin !== 'object' ||
    Array.isArray(pin) ||
    Object.keys(pin).length !== keys.length ||
    !keys.every(key => Object.hasOwn(pin, key))
  ) {
    return;
  }
  return pin;
}

function validNames(names) {
  return (
    Array.isArray(names) &&
    names.length > 0 &&
    names.length <= MAX_SOURCES &&
    new Set(names).size === names.length &&
    names.every(
      name =>
        typeof name === 'string' &&
        SECRET_NAME.test(name) &&
        name !== TOKEN_BINDING &&
        !PIN_NAMES.includes(name)
    )
  );
}

/** The pins and window this tick may act on, or the refusal outcome. */
function admit(controller, env, service, folderPattern) {
  const deployment = parsePin(env, 'BATCH_COPY_DEPLOYMENT', ['service', 'environment', 'batchId']);
  const activation = parsePin(env, 'BATCH_COPY_ACTIVATION', ['batchId', 'notBefore', 'expiresAt']);
  const sources = parsePin(env, 'BATCH_COPY_SOURCES', ['folder', 'names']);
  if (!deployment && !activation && !sources) return { outcome: 'unarmed' };
  if (
    !deployment ||
    !activation ||
    !sources ||
    deployment.service !== service ||
    deployment.environment !== 'production' ||
    typeof deployment.batchId !== 'string' ||
    !BATCH_ID.test(deployment.batchId) ||
    activation.batchId !== deployment.batchId ||
    typeof sources.folder !== 'string' ||
    !folderPattern(sources.folder) ||
    !validNames(sources.names)
  ) {
    return { outcome: 'invalid_pins' };
  }
  const { notBefore, expiresAt } = activation;
  if (
    !Number.isSafeInteger(notBefore) ||
    !Number.isSafeInteger(expiresAt) ||
    notBefore < 0 ||
    expiresAt <= notBefore ||
    expiresAt - notBefore > MAX_WINDOW_MS
  ) {
    return { outcome: 'invalid_pins' };
  }
  const inWindow = () => {
    const now = Date.now();
    return now >= notBefore && now < expiresAt;
  };
  const scheduled = controller.scheduledTime;
  if (!Number.isSafeInteger(scheduled) || scheduled < notBefore || scheduled >= expiresAt) {
    return { outcome: 'outside_window', batchId: deployment.batchId };
  }
  if (!inWindow()) return { outcome: 'outside_window', batchId: deployment.batchId };
  const token = ownData(env, TOKEN_BINDING);
  if (typeof token !== 'string' || token.length === 0) {
    return { outcome: 'unarmed', batchId: deployment.batchId };
  }
  return {
    batchId: deployment.batchId,
    folder: sources.folder,
    names: sources.names,
    token,
    inWindow,
  };
}

async function exportTick(controller, env, service, folderPattern, readValue, fetchImpl) {
  const admitted = admit(controller, env, service, folderPattern);
  if (admitted.outcome) return admitted;
  const { batchId, folder, names, token, inWindow } = admitted;
  // No request starts after the cutoff, retries included, and no retry waits past it; the writer
  // reports such a row `failed`.
  const send = fetchImpl ?? ((url, init) => fetch(url, init));
  const bounded = (url, init) => {
    if (!inWindow()) return Promise.reject(new Error('Export window closed'));
    return send(url, init);
  };
  const sleep = ms =>
    inWindow() ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve();
  const rows = {};
  for (const name of names) {
    let value;
    try {
      value = inWindow() ? await readValue(ownData(env, name)) : undefined;
    } catch {
      value = undefined;
    }
    rows[name] =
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

/** Copy the pinned `secret_text` bindings of `service` (the Worker's own script name). */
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

/** Copy the pinned Secrets Store bindings of the temporary Store exporter Worker. */
export function runStoreExporter(controller, env, fetchImpl) {
  return runExporter(
    controller,
    env,
    STORE_EXPORTER,
    folder => STORE_FOLDER.test(folder),
    // On workerd RPC stubs `get` resolves as a remote method; a plain string is not a Store binding.
    binding =>
      binding !== null && typeof binding === 'object' && typeof binding.get === 'function'
        ? binding.get()
        : undefined,
    fetchImpl
  );
}
