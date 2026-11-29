import { createInfisicalReviewedWriter } from './infisical-reviewed-create.mjs';
import { createManifest } from './manifest.mjs';
import { runScheduledWorkerCopy } from './scheduled-worker-copy.mjs';
import { workerExportSources } from './worker-export-rows.mjs';

export const WORKER_EXPORT_CRON = '13-58/5 * * * *';
const BATCH_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_WINDOW_MS = 3 * 60 * 60 * 1000;
const TOKEN_BINDING = 'MIGRATION_EXPORT_TOKEN';

function ownData(env, name) {
  return Object.getOwnPropertyDescriptor(env, name)?.value;
}

function parsePin(text, keys) {
  if (typeof text !== 'string') return;
  try {
    const pin = JSON.parse(text);
    if (
      pin &&
      typeof pin === 'object' &&
      Object.keys(pin).length === keys.length &&
      keys.every(key => Object.hasOwn(pin, key)) &&
      // Valid keys and scalar pin values contain no colons. Reject duplicate members too.
      text.split(':').length === keys.length + 1
    ) {
      return pin;
    }
  } catch {
    // Never relay a parser error that can quote its input.
  }
}

export function isWorkerExportSchedule(controller) {
  return controller.cron === WORKER_EXPORT_CRON;
}

async function copyForTick(env, service, scheduledAt) {
  const deploymentPin = ownData(env, 'BATCH_COPY_DEPLOYMENT');
  const activationPin = ownData(env, 'BATCH_COPY_ACTIVATION');
  if (deploymentPin === undefined || activationPin === undefined) return { outcome: 'unarmed' };

  const deployment = parsePin(deploymentPin, ['service', 'environment', 'batchId']);
  const activation = parsePin(activationPin, ['batchId', 'notBefore', 'expiresAt']);
  if (
    !deployment ||
    deployment.service !== service ||
    deployment.environment !== 'production' ||
    typeof deployment.batchId !== 'string' ||
    !BATCH_ID.test(deployment.batchId)
  ) {
    return { outcome: 'scope_mismatch' };
  }
  if (!activation) return { outcome: 'invalid_activation' };
  const { batchId, notBefore, expiresAt } = activation;
  if (batchId !== deployment.batchId) return { outcome: 'scope_mismatch' };
  if (
    !Number.isSafeInteger(notBefore) ||
    !Number.isSafeInteger(expiresAt) ||
    notBefore < 0 ||
    expiresAt <= notBefore ||
    expiresAt - notBefore > MAX_WINDOW_MS
  ) {
    return { outcome: 'invalid_activation' };
  }
  const inWindow = time => Number.isSafeInteger(time) && time >= notBefore && time < expiresAt;
  if (!inWindow(scheduledAt) || !inWindow(Date.now())) return { outcome: 'outside_window' };

  const sources = workerExportSources(service);
  if (!sources) return { outcome: 'scope_mismatch' };
  // The rollout must verify the cross-script account, script, class and namespace. Workers
  // expose a namespace handle here, not its binding's configured script identity.
  const claims = ownData(env, 'BATCH_COPY_CLAIMS');
  if (typeof claims?.getByName !== 'function' || !Object.hasOwn(env, TOKEN_BINDING)) {
    return { outcome: 'unarmed' };
  }

  const scope = { runtime: 'workers', service, environment: 'production' };
  const manifest = createManifest(
    Object.keys(sources).map(source => ({
      ...scope,
      source,
      destination: `/migration-temp/workers/${service}/${source}`,
    }))
  );

  let stopped;
  let accessToken;
  let writer;
  function isActive() {
    if (
      ownData(env, 'BATCH_COPY_DEPLOYMENT') === deploymentPin &&
      ownData(env, 'BATCH_COPY_ACTIVATION') === activationPin &&
      inWindow(Date.now())
    ) {
      return true;
    }
    stopped = 'inactive';
    return false;
  }

  const result = await runScheduledWorkerCopy({
    manifest,
    batch: { id: batchId, scope },
    attestation: {
      batchId: deployment.batchId,
      scope: {
        runtime: 'workers',
        service: deployment.service,
        environment: deployment.environment,
      },
    },
    activation: { armed: true, notBefore, expiresAt },
    scheduledAt,
    now: Date.now,
    isEnabled: isActive,
    createClaim(claim) {
      return isActive() ? claims.getByName(claim.key).createClaim(claim) : 'refused';
    },
    readApprovedSource(source) {
      // The orchestrator awaits its checks. Check again at each synchronous I/O boundary.
      if (!isActive()) return;
      if (accessToken === undefined) {
        const token = ownData(env, TOKEN_BINDING);
        if (typeof token !== 'string' || token.length === 0) {
          stopped = 'unarmed';
          return;
        }
        accessToken = token;
      }
      const kind = ownData(sources, source);
      const binding = ownData(env, source);
      if (kind === 'text') return typeof binding === 'string' ? binding : undefined;
      if (kind !== 'store' || binding === null || typeof binding !== 'object') return;
      // On Workerd RPC stubs, `.call` resolves as a remote method, not Function.prototype.call.
      if (typeof binding.get === 'function' && isActive()) return binding.get();
    },
    createAtApprovedDestination(request) {
      if (!isActive()) return 'unconfirmed';
      writer ??= createInfisicalReviewedWriter({
        manifest,
        scope,
        accessToken,
        fetchImpl(url, init) {
          if (!isActive()) throw new Error('Inactive Worker export');
          return fetch(url, init);
        },
      });
      return writer(request);
    },
  });
  return stopped ? { outcome: stopped } : result;
}

export async function runWorkerExporter(controller, env, service) {
  if (!isWorkerExportSchedule(controller)) return { outcome: 'wrong_schedule' };
  let result;
  try {
    result = await copyForTick(env, service, controller.scheduledTime);
  } catch {
    result = { outcome: 'work_failed' };
  }
  console.log(JSON.stringify(result));
  return result;
}
