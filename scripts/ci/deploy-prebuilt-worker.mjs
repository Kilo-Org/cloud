import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsoncToJson } from '../jsonc.mjs';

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
  } = {}
) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = spawn(wranglerBin, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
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

const isMain =
  Boolean(process.argv[1]) &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
if (isMain) {
  const { BUNDLE_TAG, CLOUDFLARE_API_TOKEN, RUNNER_TEMP, SOURCE_SHA, TARGET_ENVIRONMENT, WORKER } =
    process.env;
  if (!CLOUDFLARE_API_TOKEN) throw new Error('STS did not return a deploy token');

  const configPath = 'wrangler.jsonc';
  const config = JSON.parse(jsoncToJson(readFileSync(configPath, 'utf8')));
  const environment = TARGET_ENVIRONMENT === 'production' ? undefined : TARGET_ENVIRONMENT;
  for (const block of [config, config.env?.[environment]]) {
    // --no-bundle skips bundling, not Wrangler custom builds or container builds.
    if (block?.build?.command || block?.containers?.length || block?.base_dir) {
      throw new Error(
        'The prebuilt Worker deploy cannot run custom builds or override the module root'
      );
    }
  }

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
  process.exitCode = runWranglerDeployWithRetry('./node_modules/.bin/wrangler', args);
}
