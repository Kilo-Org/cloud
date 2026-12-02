#!/usr/bin/env node
// Reads the four Pages secrets from the deploy workload's STS bundle and writes them with
// `wrangler secret bulk` in one process. Nothing is written to GITHUB_OUTPUT or to disk: the OIDC
// token, the bundle and the four values stay in memory, and the bulk document reaches Wrangler only
// on its stdin. Output is names and status only.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SECRET_NAMES = Object.freeze([
  'NOTEBOOK_CLOUD_APP_SESSION_KEYS',
  'PAGES_KILO_EXCHANGE_SECRET',
  'PAGES_SLACK_BOT_TOKEN',
  'PAGES_SLACK_SIGNING_SECRET',
]);

const STS_ORIGINS = new Set(['https://sts.kiloapps.io', 'https://sts-staging.kiloapps.io']);
const DEFAULT_WORKLOAD = 'ci-deploy-pages-dev';
const OIDC_TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
// Wrangler prints these after a finished bulk upload. Require both; an exit 0 with no receipt is
// a failure, and the captured output itself is never printed.
const BULK_FINISHED = /Finished processing secrets file:/;
const BULK_OUTCOME = /(?:secrets? successfully created|No secrets were created or deleted)/;

function requireString(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} is missing`);
  return value;
}

/** The STS audience URL for the OIDC request; the audience claim is the STS origin. */
export function audienceUrl(oidcRequestUrl, stsUrl) {
  const url = new URL(requireString(oidcRequestUrl, 'ACTIONS_ID_TOKEN_REQUEST_URL'));
  url.searchParams.set('audience', stsUrl);
  return url;
}

async function answerJson(response, label) {
  if (response.status !== 200) throw new Error(`${label} returned HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error(`${label} returned no JSON`);
  }
}

/**
 * Fetches the workload's bundle and returns the four values. Errors never quote the OIDC token, a
 * bundle body or a value; they name the step and, at most, the missing secret names.
 */
export async function fetchBundle({
  oidcRequestUrl,
  oidcRequestToken,
  stsUrl,
  workload = DEFAULT_WORKLOAD,
  fetchImpl = fetch,
}) {
  requireString(oidcRequestToken, 'ACTIONS_ID_TOKEN_REQUEST_TOKEN');
  const tokenResponse = await fetchImpl(audienceUrl(oidcRequestUrl, stsUrl), {
    headers: { authorization: `Bearer ${oidcRequestToken}`, accept: 'application/json' },
  });
  const { value: oidcToken } = await answerJson(tokenResponse, 'GitHub OIDC token request');
  if (typeof oidcToken !== 'string' || !OIDC_TOKEN.test(oidcToken)) {
    throw new Error('GitHub OIDC token request returned no token');
  }
  const bundleResponse = await fetchImpl(`${stsUrl}/v1/bundle`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${oidcToken}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: '{}',
  });
  const bundle = await answerJson(bundleResponse, 'STS bundle request');
  if (
    bundle?.status !== 'ok' ||
    bundle.workload !== workload ||
    bundle.stale !== false ||
    typeof bundle.secrets !== 'object' ||
    bundle.secrets === null ||
    !Array.isArray(bundle.missing)
  ) {
    throw new Error(`STS returned no usable ${workload} bundle`);
  }
  const secrets = {};
  const absent = [];
  for (const name of SECRET_NAMES) {
    const entry = bundle.secrets[name];
    const value = entry?.value;
    if (typeof value !== 'string' || value.length === 0) absent.push(name);
    else secrets[name] = value;
  }
  if (absent.length > 0) throw new Error(`STS bundle lacks: ${absent.join(', ')}`);
  return secrets;
}

/**
 * Sends the four values to `wrangler secret bulk` on stdin. Both outputs are captured so Wrangler
 * cannot echo a value into the job log. An exit 0 without the completion receipt fails; a failure
 * is reported by exit code only.
 */
export function runBulk(
  secrets,
  { spawnImpl = spawnSync, cwd = process.cwd(), env = process.env } = {}
) {
  const childEnv = {
    ...env,
    WRANGLER_LOG: 'none',
    WRANGLER_WRITE_LOGS: 'false',
    WRANGLER_LOG_SANITIZE: 'true',
    WRANGLER_SEND_METRICS: 'false',
  };
  for (const name of SECRET_NAMES) delete childEnv[name];
  const result = spawnImpl(path.join(cwd, 'node_modules', '.bin', 'wrangler'), ['secret', 'bulk'], {
    cwd,
    env: childEnv,
    input: JSON.stringify(secrets),
    stdio: ['pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  if (result.error) throw new Error('wrangler could not start');
  if (result.status !== 0) throw new Error(`wrangler secret bulk exited ${result.status}`);
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (!BULK_FINISHED.test(output) || !BULK_OUTCOME.test(output)) {
    throw new Error('wrangler secret bulk returned no completion receipt');
  }
  return SECRET_NAMES;
}

export async function main({ env = process.env, fetchImpl = fetch, spawnImpl = spawnSync } = {}) {
  const stsUrl = env.STS_URL || 'https://sts.kiloapps.io';
  if (!STS_ORIGINS.has(stsUrl)) throw new Error('STS_URL is not an STS origin');
  const workload = env.PAGES_SECRETS_WORKLOAD || DEFAULT_WORKLOAD;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(workload)) throw new Error('workload is not a name');
  const secrets = await fetchBundle({
    oidcRequestUrl: requireString(env.ACTIONS_ID_TOKEN_REQUEST_URL, 'ACTIONS_ID_TOKEN_REQUEST_URL'),
    oidcRequestToken: requireString(
      env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN'
    ),
    stsUrl,
    workload,
    fetchImpl,
  });
  runBulk(secrets, { spawnImpl, env });
  process.stdout.write(
    `pages-worker-secrets: wrote ${SECRET_NAMES.length} names: ${SECRET_NAMES.join(' ')}\n`
  );
  return SECRET_NAMES;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`pages-worker-secrets: ${error.message}\n`);
    process.exit(1);
  });
}
