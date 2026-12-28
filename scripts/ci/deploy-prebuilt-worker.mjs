import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsoncToJson } from '../jsonc.mjs';
import { checkDeploymentRouting } from './check-worker-routing.mjs';

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 5000;

const TRANSIENT_WRANGLER_PATTERNS = [
  /Unable to fetch bindings, routes, or services metadata/i,
  /\b(?:500|502|503|504|429)\b.*\b(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout|Too Many Requests)\b/i,
  /status\s*(?:code)?\s*[:=]?\s*(?:500|502|503|504|429)\b/i,
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|UND_ERR_CONNECT_TIMEOUT)\b/i,
  /fetch failed|socket hang up|network timeout|timed out/i,
];

const DETERMINISTIC_WRANGLER_PATTERNS = [
  /\b(?:400|401|403|404)\b.*\b(?:Bad Request|Unauthorized|Forbidden|Not Found)\b/i,
  /Authentication error|Invalid access token|not authorized/i,
];

export function isTransientWranglerFailure(output) {
  if (!output) return false;
  if (DETERMINISTIC_WRANGLER_PATTERNS.some(pattern => pattern.test(output))) {
    return false;
  }
  return TRANSIENT_WRANGLER_PATTERNS.some(pattern => pattern.test(output));
}

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The config file a `wrangler deploy` argument list reads, Wrangler's last `--config` winning. */
export function wranglerConfigFromArgs(args) {
  const tokens = Array.isArray(args) ? args.map(String) : [];
  let config = 'wrangler.jsonc';
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--config') {
      config = tokens[index + 1] ?? '';
      index += 1;
    } else if (token.startsWith('--config=')) {
      config = token.slice('--config='.length);
    }
  }
  return config;
}

/** The environment a `wrangler deploy` argument list targets; no `--env` is production. */
export function wranglerEnvironmentFromArgs(args) {
  const tokens = Array.isArray(args) ? args.map(String) : [];
  let environment = 'production';
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--env') {
      environment = tokens[index + 1] ?? '';
      index += 1;
    } else if (token.startsWith('--env=')) {
      environment = token.slice('--env='.length);
    }
  }
  return environment;
}

export function runWranglerDeployWithRetry(
  wranglerBin,
  args,
  {
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    retryBaseMs = DEFAULT_RETRY_BASE_MS,
    spawn = spawnSync,
    sleep = sleepSync,
    writeStdout = text => process.stdout.write(text),
    writeStderr = text => process.stderr.write(text),
    beforeDeploy,
    cwd,
  } = {}
) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (beforeDeploy) beforeDeploy({ attempt, args });
    const options = { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 };
    if (cwd) options.cwd = cwd;
    const result = spawn(wranglerBin, args, options);
    if (result.stdout) writeStdout(result.stdout);
    if (result.stderr) writeStderr(result.stderr);
    if (result.error) throw result.error;
    if (result.status === 0) return 0;

    const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    if (attempt >= maxAttempts || !isTransientWranglerFailure(combined)) {
      return result.status ?? 1;
    }

    const waitMs = retryBaseMs * attempt;
    writeStderr(
      `::warning::wrangler deploy failed with a transient error (attempt ${attempt} of ${maxAttempts}); retrying in ${Math.round(waitMs / 1000)}s\n`
    );
    sleep(waitMs);
  }
  return 1;
}

/**
 * Deploy the verified prebuilt archive with the routing guard checked before
 * every Wrangler invocation, including an internal retry. The guard reads the
 * approved ownership snapshot and this script from the workflow revision.
 */
export function runPrebuiltDeploy({
  cwd = process.cwd(),
  env = process.env,
  wranglerBin,
  policyPath,
  spawn = spawnSync,
  sleep = sleepSync,
  writeStdout = text => process.stdout.write(text),
  writeStderr = text => process.stderr.write(text),
} = {}) {
  const { BUNDLE_TAG, CLOUDFLARE_API_TOKEN, RUNNER_TEMP, SOURCE_SHA, TARGET_ENVIRONMENT, WORKER } =
    env;
  if (!CLOUDFLARE_API_TOKEN) throw new Error('STS did not return a deploy token');

  const configPath = existsSync(join(cwd, 'wrangler.runtime-generated.json'))
    ? 'wrangler.runtime-generated.json'
    : 'wrangler.jsonc';
  const environment = TARGET_ENVIRONMENT === 'production' ? undefined : TARGET_ENVIRONMENT;

  // The config from the checkout supplies bindings and migrations. The verified archive supplies
  // only the entry and its sibling modules; Wrangler applies the checked-in rules without rebundling.
  const entry = join(RUNNER_TEMP, 'worker-bundle', 'index.js');
  const args = ['deploy', entry, '--config', configPath, '--no-bundle'];
  if (environment) args.push('--env', environment);
  if (BUNDLE_TAG) args.push('--tag', BUNDLE_TAG);
  if (WORKER === 'services/sts') {
    if (!SOURCE_SHA) throw new Error('The STS deploy requires the checked-out commit SHA');
    args.push('--var', `STS_BUILD_GIT_SHA:${SOURCE_SHA}`);
  }

  const beforeDeploy = deployArgs => {
    checkDeploymentRouting({
      worker: WORKER,
      config: wranglerConfigFromArgs(deployArgs),
      environment: wranglerEnvironmentFromArgs(deployArgs),
      workerDir: cwd,
      policyPath,
    });
  };
  const binary = wranglerBin ?? resolve(cwd, 'node_modules/.bin/wrangler');
  try {
    // Check once before reading the config for build restrictions, then again
    // before every actual Wrangler attempt.
    checkDeploymentRouting({
      worker: WORKER,
      config: configPath,
      environment: wranglerEnvironmentFromArgs(args),
      workerDir: cwd,
      policyPath,
    });
    // The prebuilt Worker deploy cannot run custom builds or override the module root.
    const config = JSON.parse(jsoncToJson(readFileSync(join(cwd, configPath), 'utf8')));
    for (const block of [config, config.env?.[environment]]) {
      if (block?.build?.command || block?.containers?.length || block?.base_dir) {
        throw new Error(
          'The prebuilt Worker deploy cannot run custom builds or override the module root'
        );
      }
    }
    return runWranglerDeployWithRetry(binary, args, {
      beforeDeploy: ({ args: attemptArgs }) => beforeDeploy(attemptArgs),
      cwd,
      spawn,
      sleep,
      writeStdout,
      writeStderr,
    });
  } catch (error) {
    writeStderr(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
if (isMain) {
  try {
    process.exitCode = runPrebuiltDeploy({ cwd: process.cwd(), env: process.env });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
