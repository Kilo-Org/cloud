#!/usr/bin/env node
// Reads the four Pages secrets from the deploy workload's STS bundle and writes them to the
// existing pages-dev Worker in one bulk PATCH (one new version). Nothing is written to
// GITHUB_OUTPUT, a file or argv: the OIDC token, the bundle and the values stay in memory and
// reach Cloudflare only in the request body. Output is names and status only.
import { pathToFileURL } from 'node:url';

export const SECRET_NAMES = Object.freeze([
  'NOTEBOOK_CLOUD_APP_SESSION_KEYS',
  'PAGES_KILO_EXCHANGE_SECRET',
  'PAGES_SLACK_BOT_TOKEN',
  'PAGES_SLACK_SIGNING_SECRET',
]);

const STS_ORIGINS = new Set(['https://sts.kiloapps.io', 'https://sts-staging.kiloapps.io']);
const DEFAULT_WORKLOAD = 'ci-deploy-pages-dev';
const WORKER = 'pages-dev';
const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
const OIDC_TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const ACCOUNT_ID = /^[0-9a-f]{32}$/;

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
 * Writes all four values to the existing Worker in one bulk PATCH, which creates one new version.
 * A 404 means the Worker does not exist and fails the run; a non-200, `success: false`, or a
 * receipt whose binding names differ from the four also fails. The receipt is never printed.
 */
export async function patchSecrets(secrets, { accountId, token, fetchImpl = fetch } = {}) {
  if (!ACCOUNT_ID.test(accountId ?? '')) throw new Error('CLOUDFLARE_ACCOUNT_ID is invalid');
  requireString(token, 'CLOUDFLARE_API_TOKEN');
  const response = await fetchImpl(
    `${CLOUDFLARE_API}/accounts/${accountId}/workers/scripts/${WORKER}/secrets-bulk`,
    {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        secrets: Object.fromEntries(
          SECRET_NAMES.map(name => [name, { name, text: secrets[name], type: 'secret_text' }])
        ),
      }),
    }
  );
  if (response.status === 404) throw new Error(`Cloudflare Worker ${WORKER} was not found`);
  if (response.status !== 200)
    throw new Error(`Cloudflare bulk secrets PATCH returned HTTP ${response.status}`);
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error('Cloudflare returned no receipt');
  }
  const names = body?.success === true && body?.result ? Object.keys(body.result) : [];
  const confirmed =
    names.length === SECRET_NAMES.length &&
    SECRET_NAMES.every(name => body.result[name]?.name === name);
  if (!confirmed) throw new Error('Cloudflare receipt does not bind the four secret names');
  return [...SECRET_NAMES];
}

export async function main({ env = process.env, fetchImpl = fetch } = {}) {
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
  const written = await patchSecrets(secrets, {
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    token: env.CLOUDFLARE_API_TOKEN,
    fetchImpl,
  });
  process.stdout.write(
    `pages-worker-secrets: wrote ${written.length} names: ${written.join(' ')}\n`
  );
  return written;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`pages-worker-secrets: ${error.message}\n`);
    process.exit(1);
  });
}
