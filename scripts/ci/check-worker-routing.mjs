#!/usr/bin/env node
// Block unauthorized Worker route, custom-domain and exposure changes.
//
// Wrangler's wrangler.jsonc remains the source of the desired routing. The
// checked-in scripts/ci/worker-routing.json is the reviewed ownership snapshot
// generated from every tracked wrangler.jsonc. The pull request check requires
// the snapshot to match the current configuration and rejects overlapping host
// claims between Workers. Each dedicated deploy reads the snapshot and this
// script from the independently approved workflow revision, then compares the
// exact configuration Wrangler is about to upload with that snapshot before
// every attempt.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { effectiveRoutes } from '../deploy-bundle.mjs';
import { jsoncToJson } from '../jsonc.mjs';

export const SNAPSHOT_VERSION = 1;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MODULE_DIR, '../..');
const DEFAULT_POLICY_PATH = join(MODULE_DIR, 'worker-routing.json');
const ENTRY_FIELDS = ['custom_domains', 'preview_urls', 'routes', 'worker', 'workers_dev'];
const ROUTING_FIELDS = ['worker', 'routes', 'custom_domains', 'workers_dev', 'preview_urls'];
const WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export const ROUTING_NEXT_STEP =
  'Next step: update scripts/ci/worker-routing.json in the same pull request and get a code-owner review; for an emergency code rollback, deploy a pinned version with worker-version-deploy.yml (wrangler versions deploy), which does not publish routing configuration.';

const INVENTORY_NEXT_STEP =
  'Next step: restore scripts/ci/worker-routing.json from the independently approved workflow revision and rerun the check; do not deploy unverified routing.';

const CONFIG_NEXT_STEP =
  'Next step: make wrangler.jsonc valid JSONC with supported routes, workers_dev and preview_urls values, then retry the deployment.';

export class WorkerRoutingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorkerRoutingError';
  }
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function routingFailure(worker, environment, field, detail, nextStep = ROUTING_NEXT_STEP) {
  return new WorkerRoutingError(
    `Worker ${worker} environment ${environment}: field ${field} ${detail}. ${nextStep}`
  );
}

function throwRouting(worker, environment, field, detail, nextStep = ROUTING_NEXT_STEP) {
  throw routingFailure(worker, environment, field, detail, nextStep);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(item => canonicalJson(item));
  if (isObject(value)) {
    const result = {};
    for (const key of Object.keys(value).sort()) result[key] = canonicalJson(value[key]);
    return result;
  }
  return value;
}

/** The host part of a route pattern or custom-domain pattern, lower case. */
export function routeHost(pattern) {
  const raw = String(pattern ?? '').trim();
  const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  return withoutScheme.split('/')[0].toLowerCase();
}

function escapeHost(host) {
  return host.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/** Whether two route hosts cover any common hostname. */
export function hostsOverlap(left, right) {
  const a = routeHost(left);
  const b = routeHost(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const leftPattern = new RegExp(`^${escapeHost(a).replace(/\*/g, '.*')}$`);
  const rightPattern = new RegExp(`^${escapeHost(b).replace(/\*/g, '.*')}$`);
  return leftPattern.test(b) || rightPattern.test(a);
}

function environmentNames(rawConfig) {
  if (rawConfig.env === undefined) return ['production'];
  if (!isObject(rawConfig.env)) {
    throwRouting('wrangler.jsonc', 'production', 'env', 'is not an object', CONFIG_NEXT_STEP);
  }
  return [
    'production',
    ...Object.keys(rawConfig.env)
      .filter(name => name !== 'production')
      .sort(),
  ];
}

function pick(value, fallback) {
  return value !== undefined ? value : fallback;
}

function normalizeRouteEntry(entry, worker, environment) {
  if (typeof entry === 'string') {
    const pattern = entry.trim();
    if (!pattern || !routeHost(pattern)) {
      throwRouting(
        worker,
        environment,
        'routes',
        'contains an empty route pattern',
        CONFIG_NEXT_STEP
      );
    }
    return { custom_domain: false, route: { pattern } };
  }
  if (!isObject(entry)) {
    throwRouting(
      worker,
      environment,
      'routes',
      'contains an entry that is not a string or object',
      CONFIG_NEXT_STEP
    );
  }
  const pattern = typeof entry.pattern === 'string' ? entry.pattern.trim() : '';
  if (!pattern || !routeHost(pattern)) {
    throwRouting(
      worker,
      environment,
      'routes',
      'contains a route without a pattern',
      CONFIG_NEXT_STEP
    );
  }
  if (entry.custom_domain !== undefined && typeof entry.custom_domain !== 'boolean') {
    throwRouting(
      worker,
      environment,
      'routes',
      `route ${pattern} has a non-boolean custom_domain`,
      CONFIG_NEXT_STEP
    );
  }
  if (entry.custom_domain === true) {
    return { custom_domain: true, route: { pattern } };
  }
  const route = { pattern };
  for (const key of ['zone_id', 'zone_name']) {
    if (entry[key] === undefined) continue;
    if (typeof entry[key] !== 'string') {
      throwRouting(
        worker,
        environment,
        'routes',
        `route ${pattern} has a non-string ${key}`,
        CONFIG_NEXT_STEP
      );
    }
    route[key] = entry[key];
  }
  return { custom_domain: false, route };
}

function routeSortKey(route) {
  return [route.pattern, route.zone_id ?? '', route.zone_name ?? ''].join('\u0000');
}

/**
 * The normalized routing of one wrangler.jsonc environment, with Wrangler's
 * inheritance and route precedence. `environment` is `production` for the
 * top-level document or an `env.<name>` key.
 */
export function normalizeWorkerRouting(
  rawConfig,
  environment = 'production',
  configPath = 'wrangler.jsonc'
) {
  if (!isObject(rawConfig)) {
    throwRouting(configPath, environment, 'config', 'is not a JSON object', CONFIG_NEXT_STEP);
  }
  const envName = environment || 'production';
  const topName = rawConfig.name;
  if (typeof topName !== 'string' || !WORKER_NAME.test(topName)) {
    throwRouting(configPath, envName, 'worker', 'has no valid top-level name', CONFIG_NEXT_STEP);
  }
  let block = rawConfig;
  let workerName = topName;
  if (envName !== 'production') {
    if (!isObject(rawConfig.env) || !Object.hasOwn(rawConfig.env, envName)) {
      throwRouting(configPath, envName, 'config', `has no env.${envName} block`, CONFIG_NEXT_STEP);
    }
    block = rawConfig.env[envName];
    if (!isObject(block)) {
      throwRouting(
        configPath,
        envName,
        'config',
        `env.${envName} is not an object`,
        CONFIG_NEXT_STEP
      );
    }
    workerName =
      block.name !== undefined ? block.name : topName ? `${topName}-${envName}` : undefined;
  }
  if (typeof workerName !== 'string' || !WORKER_NAME.test(workerName)) {
    throwRouting(
      configPath,
      envName,
      'worker',
      'has no valid Worker script name',
      CONFIG_NEXT_STEP
    );
  }

  const merge = key =>
    envName === 'production' ? rawConfig[key] : pick(block[key], rawConfig[key]);
  const routesValue = merge('routes');
  const routeValue = merge('route');
  if (routesValue !== undefined && !Array.isArray(routesValue)) {
    throwRouting(configPath, envName, 'routes', 'is not an array', CONFIG_NEXT_STEP);
  }
  if (routeValue !== undefined && typeof routeValue !== 'string' && !isObject(routeValue)) {
    throwRouting(configPath, envName, 'route', 'is not a string or object', CONFIG_NEXT_STEP);
  }
  const merged = { route: routeValue, routes: routesValue };
  const entries = effectiveRoutes(merged);
  const customDomains = [];
  const routes = new Map();
  for (const entry of entries) {
    const normalized = normalizeRouteEntry(entry, workerName, envName);
    if (normalized.custom_domain) customDomains.push(normalized.route.pattern);
    else routes.set(canonicalJson(normalized.route), normalized.route);
  }
  const workersDevValue = merge('workers_dev');
  if (workersDevValue !== undefined && typeof workersDevValue !== 'boolean') {
    throwRouting(configPath, envName, 'workers_dev', 'is not a boolean', CONFIG_NEXT_STEP);
  }
  const previewUrlsValue = merge('preview_urls');
  if (previewUrlsValue !== undefined && typeof previewUrlsValue !== 'boolean') {
    throwRouting(configPath, envName, 'preview_urls', 'is not a boolean', CONFIG_NEXT_STEP);
  }
  return {
    custom_domains: [...new Set(customDomains)].sort(),
    preview_urls: previewUrlsValue ?? null,
    routes: [...routes.values()].sort((left, right) =>
      routeSortKey(left) < routeSortKey(right)
        ? -1
        : routeSortKey(left) > routeSortKey(right)
          ? 1
          : 0
    ),
    worker: workerName,
    workers_dev: workersDevValue ?? entries.length === 0,
  };
}

/** Every tracked wrangler.jsonc in the repository checkout. */
export function listWranglerConfigs(repoRoot = REPO_ROOT) {
  let output;
  try {
    output = execFileSync('git', ['ls-files', '-z', '--', '*wrangler.jsonc'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
  } catch (error) {
    throw new WorkerRoutingError(
      `Worker repository environment repository: config could not list wrangler.jsonc files (${error.message}). Next step: run this check in a Git checkout of the repository.`
    );
  }
  return output
    .split('\0')
    .filter(Boolean)
    .filter(file => file === 'wrangler.jsonc' || file.endsWith('/wrangler.jsonc'))
    .sort();
}

function readWorkerConfig(repoRoot, configPath) {
  let text;
  try {
    text = readFileSync(join(repoRoot, configPath), 'utf8');
  } catch (error) {
    throwRouting(
      configPath,
      'production',
      'config',
      `could not be read (${error.code ?? error.message})`,
      CONFIG_NEXT_STEP
    );
  }
  try {
    return JSON.parse(jsoncToJson(text));
  } catch (error) {
    throwRouting(
      configPath,
      'production',
      'config',
      `is not valid JSONC (${error.message})`,
      CONFIG_NEXT_STEP
    );
  }
}

/**
 * The deterministic ownership snapshot for the given config paths (or every
 * tracked wrangler.jsonc of the checkout when omitted).
 */
export function generateRoutingSnapshot({ repoRoot = REPO_ROOT, configPaths } = {}) {
  const files = [...(configPaths ?? listWranglerConfigs(repoRoot))].sort();
  const workers = {};
  for (const configPath of files) {
    const rawConfig = readWorkerConfig(repoRoot, configPath);
    const environments = {};
    for (const environment of environmentNames(rawConfig)) {
      environments[environment] = normalizeWorkerRouting(rawConfig, environment, configPath);
    }
    workers[configPath] = environments;
  }
  return { version: SNAPSHOT_VERSION, workers };
}

function snapshotValidationErrors(snapshot) {
  const errors = [];
  const failure = message => {
    errors.push(
      `Worker repository environment repository: ownership ${message}. ${INVENTORY_NEXT_STEP}`
    );
  };
  if (!isObject(snapshot)) {
    failure('file is not a JSON object');
    return errors;
  }
  if (snapshot.version !== SNAPSHOT_VERSION) {
    failure(`version is ${JSON.stringify(snapshot.version)}, expected ${SNAPSHOT_VERSION}`);
  }
  if (!isObject(snapshot.workers)) {
    failure('workers is not an object');
    return errors;
  }
  for (const key of Object.keys(snapshot).sort()) {
    if (key !== 'version' && key !== 'workers') failure(`has an unknown field ${key}`);
  }
  for (const configPath of Object.keys(snapshot.workers).sort()) {
    if (
      configPath.startsWith('/') ||
      configPath.includes('\\') ||
      configPath.split('/').includes('..') ||
      !(configPath === 'wrangler.jsonc' || configPath.endsWith('/wrangler.jsonc'))
    ) {
      failure(`has an invalid config path ${configPath}`);
      continue;
    }
    const environments = snapshot.workers[configPath];
    if (!isObject(environments) || Object.keys(environments).length === 0) {
      failure(`for ${configPath} has no environment entries`);
      continue;
    }
    for (const environment of Object.keys(environments).sort()) {
      const entry = environments[environment];
      const where = `${configPath} environment ${environment}`;
      if (!environment || typeof environment !== 'string') {
        failure(`for ${configPath} has an invalid environment name`);
        continue;
      }
      if (!isObject(entry)) {
        failure(`for ${where} is not an object`);
        continue;
      }
      for (const field of Object.keys(entry).sort()) {
        if (!ENTRY_FIELDS.includes(field)) failure(`for ${where} has an unknown field ${field}`);
      }
      if (typeof entry.worker !== 'string' || !WORKER_NAME.test(entry.worker)) {
        failure(`for ${where} field worker is missing or invalid`);
      }
      if (!Array.isArray(entry.custom_domains)) {
        failure(`for ${where} field custom_domains is not an array`);
      } else {
        for (const pattern of entry.custom_domains) {
          if (typeof pattern !== 'string' || !routeHost(pattern)) {
            failure(`for ${where} field custom_domains contains an invalid pattern`);
          }
        }
      }
      if (!Array.isArray(entry.routes)) {
        failure(`for ${where} field routes is not an array`);
      } else {
        for (const route of entry.routes) {
          if (!isObject(route) || typeof route.pattern !== 'string' || !routeHost(route.pattern)) {
            failure(`for ${where} field routes contains an invalid route`);
            continue;
          }
          for (const field of Object.keys(route).sort()) {
            if (!['pattern', 'zone_id', 'zone_name'].includes(field)) {
              failure(`for ${where} field routes has an unknown field ${field}`);
            }
          }
          for (const field of ['zone_id', 'zone_name']) {
            if (route[field] !== undefined && typeof route[field] !== 'string') {
              failure(`for ${where} field routes has a non-string ${field}`);
            }
          }
        }
      }
      if (typeof entry.workers_dev !== 'boolean') {
        failure(`for ${where} field workers_dev is not a boolean`);
      }
      if (entry.preview_urls !== null && typeof entry.preview_urls !== 'boolean') {
        failure(`for ${where} field preview_urls is not a boolean or null`);
      }
    }
  }
  return errors;
}

/** Overlapping host claims between two different Worker environments. */
export function routingOverlaps(snapshot) {
  if (!isObject(snapshot) || !isObject(snapshot.workers)) return [];
  const claims = [];
  for (const configPath of Object.keys(snapshot.workers).sort()) {
    for (const environment of Object.keys(snapshot.workers[configPath] ?? {}).sort()) {
      const entry = snapshot.workers[configPath][environment];
      for (const pattern of entry.custom_domains ?? []) {
        claims.push({
          configPath,
          environment,
          field: 'custom_domains',
          pattern,
          worker: entry.worker,
        });
      }
      for (const route of entry.routes ?? []) {
        claims.push({
          configPath,
          environment,
          field: 'routes',
          pattern: route.pattern,
          worker: entry.worker,
        });
      }
    }
  }
  const errors = [];
  for (let left = 0; left < claims.length; left += 1) {
    for (let right = left + 1; right < claims.length; right += 1) {
      const a = claims[left];
      const b = claims[right];
      if (a.configPath === b.configPath && a.environment === b.environment) continue;
      if (!hostsOverlap(a.pattern, b.pattern)) continue;
      errors.push(
        `Worker ${b.worker} (${b.configPath} environment ${b.environment}) field ${b.field} pattern ${b.pattern} overlaps Worker ${a.worker} (${a.configPath} environment ${a.environment}) field ${a.field} pattern ${a.pattern}. Next step: assign each host to one Worker; remove or narrow the conflicting route in the same pull request, then run node scripts/ci/check-worker-routing.mjs --write.`
      );
    }
  }
  return errors;
}

function readApprovedSnapshot(policyPath) {
  if (!existsSync(policyPath)) {
    throwRouting(
      'repository',
      'repository',
      'inventory',
      `is missing at ${policyPath}`,
      INVENTORY_NEXT_STEP
    );
  }
  let snapshot;
  try {
    snapshot = JSON.parse(readFileSync(policyPath, 'utf8'));
  } catch (error) {
    throwRouting(
      'repository',
      'repository',
      'inventory',
      `is not readable JSON (${error.message})`,
      INVENTORY_NEXT_STEP
    );
  }
  const shapeErrors = snapshotValidationErrors(snapshot);
  if (shapeErrors.length > 0) throw new WorkerRoutingError(shapeErrors[0]);
  const overlaps = routingOverlaps(snapshot);
  if (overlaps.length > 0) throw new WorkerRoutingError(overlaps[0]);
  return snapshot;
}

function summarize(value) {
  const text = JSON.stringify(value);
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function describeEntryDifference(field, expected, actual) {
  if (field === 'worker') {
    return `is ${JSON.stringify(actual)} but the approved inventory has ${JSON.stringify(expected)}`;
  }
  return `is ${summarize(actual)} but the approved inventory has ${summarize(expected)}`;
}

/**
 * Block a deploy unless the exact configuration Wrangler will read matches the
 * approved ownership snapshot of the workflow revision. `worker` is the
 * repository path such as `services/sts`; `config` is the config file relative
 * to `workerDir` that the deploy passes to Wrangler.
 */
export function checkDeploymentRouting({
  worker,
  config = 'wrangler.jsonc',
  environment = 'production',
  workerDir = process.cwd(),
  policyPath = DEFAULT_POLICY_PATH,
} = {}) {
  const envName = environment || 'production';
  if (typeof worker !== 'string' || worker.trim() === '') {
    throwRouting(
      '(unknown)',
      envName,
      'worker identity',
      'is missing from the deploy',
      ROUTING_NEXT_STEP
    );
  }
  const workerKey = worker.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (workerKey.startsWith('/') || workerKey.split('/').includes('..')) {
    throwRouting(
      worker,
      envName,
      'worker identity',
      'is not a repository-relative Worker path',
      ROUTING_NEXT_STEP
    );
  }
  if (typeof config !== 'string' || config.trim() === '') {
    throwRouting(workerKey, envName, 'config', 'is missing from the deploy', CONFIG_NEXT_STEP);
  }
  const configFile = resolve(workerDir, config);
  let source;
  try {
    source = readFileSync(configFile, 'utf8');
  } catch (error) {
    throwRouting(
      workerKey,
      envName,
      'config',
      `could not be read at ${config} (${error.code ?? error.message})`,
      CONFIG_NEXT_STEP
    );
  }
  let rawConfig;
  try {
    rawConfig = JSON.parse(jsoncToJson(source));
  } catch (error) {
    throwRouting(
      workerKey,
      envName,
      'config',
      `is not valid JSONC (${error.message})`,
      CONFIG_NEXT_STEP
    );
  }
  const candidate = normalizeWorkerRouting(rawConfig, envName, `${workerKey}/${config}`);
  const snapshot = readApprovedSnapshot(policyPath);
  const approvedConfigPath = posix.join(workerKey, 'wrangler.jsonc');
  const approved = snapshot.workers[approvedConfigPath]?.[envName];
  if (!approved) {
    throwRouting(
      workerKey,
      envName,
      'ownership',
      `has no approved entry for ${approvedConfigPath} in the workflow revision`,
      ROUTING_NEXT_STEP
    );
  }
  for (const field of ROUTING_FIELDS) {
    if (
      JSON.stringify(canonicalJson(candidate[field])) !==
      JSON.stringify(canonicalJson(approved[field]))
    ) {
      throwRouting(
        `${workerKey} (${candidate.worker})`,
        envName,
        field,
        describeEntryDifference(field, approved[field], candidate[field]),
        ROUTING_NEXT_STEP
      );
    }
  }
  return candidate;
}

function ownershipDifferenceErrors(approved, generated) {
  const errors = [];
  const workerLabel = (configPath, entry) =>
    entry?.worker ? `${configPath} (${entry.worker})` : configPath;
  const push = (configPath, environment, field, detail, entry) => {
    errors.push(
      `Worker ${workerLabel(configPath, entry)} environment ${environment}: field ${field} ${detail}. ${ROUTING_NEXT_STEP}`
    );
  };
  const approvedWorkers = isObject(approved.workers) ? approved.workers : {};
  const generatedWorkers = generated.workers;
  for (const configPath of Object.keys(generatedWorkers).sort()) {
    if (!Object.hasOwn(approvedWorkers, configPath)) {
      push(
        configPath,
        'production',
        'ownership',
        'is missing from scripts/ci/worker-routing.json',
        generatedWorkers[configPath].production
      );
      continue;
    }
    const approvedEnvs = approvedWorkers[configPath];
    const generatedEnvs = generatedWorkers[configPath];
    if (!isObject(approvedEnvs)) continue;
    for (const environment of Object.keys(generatedEnvs).sort()) {
      const expected = generatedEnvs[environment];
      const actual = approvedEnvs[environment];
      if (!actual) {
        push(
          configPath,
          environment,
          'ownership',
          'is missing from scripts/ci/worker-routing.json',
          expected
        );
        continue;
      }
      for (const field of ROUTING_FIELDS) {
        if (
          JSON.stringify(canonicalJson(expected[field])) !==
          JSON.stringify(canonicalJson(actual[field]))
        ) {
          push(
            configPath,
            environment,
            field,
            `differs from wrangler.jsonc (approved ${summarize(actual[field])}, resolved ${summarize(expected[field])})`,
            expected
          );
          break;
        }
      }
    }
    for (const environment of Object.keys(approvedEnvs).sort()) {
      if (!Object.hasOwn(generatedEnvs, environment)) {
        push(
          configPath,
          environment,
          'ownership',
          'is not present in wrangler.jsonc',
          approvedEnvs[environment]
        );
      }
    }
  }
  for (const configPath of Object.keys(approvedWorkers).sort()) {
    if (!Object.hasOwn(generatedWorkers, configPath)) {
      push(
        configPath,
        'production',
        'ownership',
        'is not a tracked wrangler.jsonc',
        approvedWorkers[configPath]?.production
      );
    }
  }
  return errors;
}

/**
 * The pull request check: the committed ownership snapshot must equal the
 * routing resolved from the repository's wrangler.jsonc files, and no two
 * Worker environments may claim the same or overlapping host.
 */
export function checkRoutingOwnership({
  repoRoot = REPO_ROOT,
  snapshotPath = join(repoRoot, 'scripts/ci/worker-routing.json'),
  configPaths,
} = {}) {
  const generated = generateRoutingSnapshot({ repoRoot, configPaths });
  const errors = [];
  let approved;
  if (!existsSync(snapshotPath)) {
    errors.push(
      `Worker repository environment repository: ownership file is missing. Next step: run node scripts/ci/check-worker-routing.mjs --write and commit scripts/ci/worker-routing.json in the same pull request.`
    );
  } else {
    try {
      approved = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    } catch (error) {
      errors.push(
        `Worker repository environment repository: ownership file is not readable JSON (${error.message}). Next step: run node scripts/ci/check-worker-routing.mjs --write and commit scripts/ci/worker-routing.json in the same pull request.`
      );
    }
  }
  if (approved !== undefined) {
    errors.push(...snapshotValidationErrors(approved));
    errors.push(...routingOverlaps(approved));
    if (JSON.stringify(canonicalJson(approved)) !== JSON.stringify(canonicalJson(generated))) {
      errors.push(...ownershipDifferenceErrors(approved, generated));
    }
  }
  errors.push(...routingOverlaps(generated));
  return { errors, generated };
}

export function formatSnapshot(snapshot) {
  const scalar = String.raw`(?:"(?:[^"\\\n]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)`;
  const text = JSON.stringify(snapshot, null, 2).replace(
    new RegExp(`\\[\\n((?:\\s+${scalar},?\\n)+)\\s*\\]`, 'g'),
    (_, body) => {
      const items = body
        .trim()
        .split('\n')
        .map(line => line.trim().replace(/,$/, ''));
      return `[${items.join(', ')}]`;
    }
  );
  return `${text}\n`;
}

function writeSnapshot(snapshot, snapshotPath) {
  const overlaps = routingOverlaps(snapshot);
  if (overlaps.length > 0) throw new WorkerRoutingError(overlaps[0]);
  writeFileSync(snapshotPath, formatSnapshot(snapshot));
}

function optionValue(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : '';
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const repoRoot = optionValue(args, '--repo') || REPO_ROOT;
  const snapshotPath =
    optionValue(args, '--output') || join(repoRoot, 'scripts/ci/worker-routing.json');
  if (args.includes('--generate')) {
    process.stdout.write(formatSnapshot(generateRoutingSnapshot({ repoRoot })));
  } else if (args.includes('--write')) {
    try {
      const generated = generateRoutingSnapshot({ repoRoot });
      writeSnapshot(generated, snapshotPath);
      process.stdout.write(`Wrote ${snapshotPath}\n`);
    } catch (error) {
      process.stderr.write(`::error::${error.message}\n`);
      process.exitCode = 1;
    }
  } else {
    const { errors } = checkRoutingOwnership({ repoRoot, snapshotPath });
    if (errors.length > 0) {
      for (const error of errors) process.stderr.write(`::error::${error}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write('Worker routing ownership matches wrangler.jsonc.\n');
    }
  }
}
