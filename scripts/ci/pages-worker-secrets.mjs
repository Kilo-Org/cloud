#!/usr/bin/env node
// Reads the selected Pages secrets from the deploy workload's STS bundle and writes them to the
// existing pages-dev Worker in one bulk PATCH (one new version). Nothing is written to
// GITHUB_OUTPUT, a file or argv: both tokens and the bundle stay in memory. The Cloudflare
// token authenticates the PATCH; only the selected Worker secrets go in its body.
import { pathToFileURL } from 'node:url';

const SESSION_KEYRING = 'NOTEBOOK_CLOUD_APP_SESSION_KEYS';
export const SECRET_NAMES = Object.freeze([
  SESSION_KEYRING,
  'PAGES_KILO_EXCHANGE_SECRET',
  'PAGES_SLACK_BOT_TOKEN',
  'PAGES_SLACK_SIGNING_SECRET',
]);

const STS_ORIGIN = 'https://sts.kiloapps.io';
const WORKLOAD = 'ci-deploy-pages-dev';
export const WORKER_TOKEN_NAME = 'PAGES_WORKER_SECRET_SYNC_CLOUDFLARE_TOKEN';
const WORKER = 'pages-dev';
const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
const OIDC_TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const ACCOUNT_ID = /^[0-9a-f]{32}$/;

function requireString(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} is missing`);
  return value;
}

/** The STS audience URL for the OIDC request; the audience claim is the STS origin. */
export function audienceUrl(oidcRequestUrl) {
  const url = new URL(requireString(oidcRequestUrl, 'ACTIONS_ID_TOKEN_REQUEST_URL'));
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('GitHub OIDC request URL must use HTTPS without credentials');
  }
  url.searchParams.set('audience', STS_ORIGIN);
  return url;
}

async function request(url, init, label, fetchImpl) {
  try {
    return await fetchImpl(url, { ...init, redirect: 'error' });
  } catch {
    throw new Error(`${label} transport failed`);
  }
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
 * Fetches the selected Worker values and the CI-only token. Errors never quote the OIDC token,
 * bundle body or a value; they name the step and, at most, the missing secret names.
 */
export async function fetchBundle({
  oidcRequestUrl,
  oidcRequestToken,
  secretNames = SECRET_NAMES,
  fetchImpl = fetch,
}) {
  requireString(oidcRequestToken, 'ACTIONS_ID_TOKEN_REQUEST_TOKEN');
  const oidcLabel = 'GitHub OIDC token request';
  const tokenResponse = await request(
    audienceUrl(oidcRequestUrl),
    { headers: { authorization: `Bearer ${oidcRequestToken}`, accept: 'application/json' } },
    oidcLabel,
    fetchImpl
  );
  const oidcToken = (await answerJson(tokenResponse, oidcLabel))?.value;
  if (typeof oidcToken !== 'string' || !OIDC_TOKEN.test(oidcToken)) {
    throw new Error('GitHub OIDC token request returned no token');
  }
  const bundleLabel = 'STS bundle request';
  const bundleResponse = await request(
    `${STS_ORIGIN}/v1/bundle`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${oidcToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: '{}',
    },
    bundleLabel,
    fetchImpl
  );
  const bundle = await answerJson(bundleResponse, bundleLabel);
  if (
    bundle?.status !== 'ok' ||
    bundle.workload !== WORKLOAD ||
    bundle.stale !== false ||
    typeof bundle.secrets !== 'object' ||
    bundle.secrets === null ||
    !Array.isArray(bundle.missing)
  ) {
    throw new Error(`STS returned no usable ${WORKLOAD} bundle`);
  }
  const secrets = {};
  const token = bundle.secrets[WORKER_TOKEN_NAME]?.value;
  const absent = [];
  if (typeof token !== 'string' || token.length === 0 || /[^!-~]/.test(token)) {
    absent.push(WORKER_TOKEN_NAME);
  }
  for (const name of secretNames) {
    const entry = bundle.secrets[name];
    const value = entry?.value;
    if (typeof value !== 'string' || value.length === 0) absent.push(name);
    else secrets[name] = value;
  }
  if (absent.length > 0) throw new Error(`STS bundle lacks: ${absent.join(', ')}`);
  return { secrets, token };
}

/**
 * Writes the selected values to the existing Worker in one bulk PATCH. A missing Worker,
 * unsuccessful response, or receipt missing a requested binding fails. Never print the receipt.
 */
export async function patchSecrets(secrets, { accountId, token, fetchImpl = fetch } = {}) {
  if (!ACCOUNT_ID.test(accountId ?? '')) throw new Error('CLOUDFLARE_ACCOUNT_ID is invalid');
  const names = Object.keys(secrets);
  const response = await request(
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
          names.map(name => [name, { name, text: secrets[name], type: 'secret_text' }])
        ),
      }),
    },
    'Cloudflare bulk secrets PATCH',
    fetchImpl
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
  const confirmed =
    body?.success === true &&
    names.every(
      name => body.result?.[name]?.name === name && body.result[name]?.type === 'secret_text'
    );
  if (!confirmed) throw new Error('Cloudflare receipt does not bind the requested secret names');
  return names;
}

export async function main({ env = process.env, fetchImpl = fetch } = {}) {
  const secretSet = env.PAGES_SECRET_SET ?? 'all';
  if (secretSet !== 'all' && secretSet !== 'session-keyring') {
    throw new Error('PAGES_SECRET_SET must be all or session-keyring');
  }
  const { secrets, token } = await fetchBundle({
    oidcRequestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
    oidcRequestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    secretNames: secretSet === 'session-keyring' ? [SESSION_KEYRING] : SECRET_NAMES,
    fetchImpl,
  });
  const written = await patchSecrets(secrets, {
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    token,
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
