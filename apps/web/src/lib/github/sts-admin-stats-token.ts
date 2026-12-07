import 'server-only';
import type { IdentityTokenSource } from '@kilocode/service-token-client';
import {
  GithubAppTokenResultSchema,
  STS_GITHUB_APP_TOKEN_HTTP_PATH,
  STS_ISSUERS,
  githubAppTokenResultHttpStatus,
} from '@kilocode/sts-contracts';
import { isConfirmedProductionRuntime, STS_URL } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { deploymentStsIdentity } from '@kilocode/web-shared/lib/sts-deployment-identity';

/**
 * The token the admin GitHub reads use: a Vercel production deployment mints the Kilo Maintainer
 * installation token from STS (`services/sts/policy/web.yaml` grants the `web` workload the
 * `pull_requests: read` and `members: read` permissions on the Kilo-Org repositories those reads
 * cover), and every other runtime reads `GITHUB_ADMIN_STATS_TOKEN`: local development, tests,
 * previews and the staging environment.
 *
 * A GitHub App installation token lives one hour, so this module holds it in memory and mints
 * again only near its end. Every read that finds no usable token shares one mint, so a cold Web
 * instance makes one STS call, not one per GitHub page.
 */
const RENEW_BEFORE_MS = 10 * 60 * 1000;
const MAX_TOKEN_AGE_MS = 45 * 60 * 1000;
/** The OIDC token and its exchange: the exchange's shared algorithm gives up after 20 s. */
const IDENTITY_TIMEOUT_MS = 25 * 1000;
/** STS answers a mint within its own 30 s object deadline; this leaves room for transit. */
const STS_TIMEOUT_MS = 35 * 1000;
/** A refused identity token is dropped inside this bound, so a slow cache never holds the mint. */
const INVALIDATE_TIMEOUT_MS = 5 * 1000;

let identity: IdentityTokenSource | null = null;
let cached: { token: string; renewAtMs: number } | null = null;
let minting: Promise<string> | null = null;

/**
 * The identity token, or a rejection once `timeoutMs` passes first. The exchange itself keeps
 * running (the process shares it, so a later mint finds the token it produced); the abandoned
 * promise keeps its sink inside the race, so its rejection cannot surface as unhandled.
 */
async function identityTokenWithin(
  source: IdentityTokenSource,
  timeoutMs: number
): Promise<string> {
  const late = Promise.withResolvers<never>();
  const handle = setTimeout(
    () => late.reject(new Error('the identity exchange was not ready in time')),
    timeoutMs
  );
  try {
    return await Promise.race([Promise.resolve().then(() => source()), late.promise]);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Drops the identity token STS refused, bounded so a source that hangs can never hold the shared
 * mint open. A source that fails to write its refusal marker makes the next mint exchange again,
 * which is still the right answer, so its failure stays out of the refusal the caller sees.
 */
async function invalidateIdentity(
  source: IdentityTokenSource,
  token: string,
  timeoutMs: number
): Promise<void> {
  const pending = Promise.resolve(source.invalidate?.(token)).catch(() => false);
  const bound = Promise.withResolvers<void>();
  const handle = setTimeout(() => bound.resolve(), timeoutMs);
  try {
    await Promise.race([pending, bound.promise]);
  } finally {
    clearTimeout(handle);
  }
}

async function mintFromSts(): Promise<string> {
  // One exchanged Vercel identity per instance, shared through the deployment's cache.
  identity ??= deploymentStsIdentity(STS_ISSUERS.production);
  const source = identity;
  let identityToken: string;
  try {
    identityToken = await identityTokenWithin(source, IDENTITY_TIMEOUT_MS);
  } catch (error) {
    // The exchange's own error is untrusted: its message can echo the OIDC token or its body.
    const name = error instanceof Error ? error.name : 'Error';
    throw new Error(`No Vercel identity token for the STS audience (${name})`);
  }
  const url = `${STS_URL.replace(/\/+$/, '')}${STS_GITHUB_APP_TOKEN_HTTP_PATH}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${identityToken}`, 'Content-Type': 'application/json' },
      // The empty body takes the policy's whole grant: its repositories and both reads.
      body: '{}',
      // The request carries the identity token: a redirect is never followed.
      redirect: 'manual',
      signal: AbortSignal.timeout(STS_TIMEOUT_MS),
    });
  } catch (error) {
    // The request carried the identity token; only its failure's name reaches the caller.
    const name = error instanceof Error ? error.name : 'Error';
    throw new Error(`STS GitHub App token request failed (${name})`);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error(`STS GitHub App token request answered a redirect (${response.status})`);
  }
  const parsed = GithubAppTokenResultSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new Error('STS GitHub App token request answered no readable result');
  }
  const result = parsed.data;
  const expectedStatus = githubAppTokenResultHttpStatus(result);
  if (response.status !== expectedStatus) {
    throw new Error(
      `STS answered ${response.status} for a ${result.status} GitHub App token result`
    );
  }
  if (result.status !== 'ok') {
    if (result.status === 'denied' && result.reason === 'identity_rejected') {
      // The deployment's exchanged identity was refused: drop it so the next mint exchanges again.
      await invalidateIdentity(source, identityToken, INVALIDATE_TIMEOUT_MS);
    }
    const reason = 'reason' in result ? `: ${result.reason}` : '';
    throw new Error(`STS refused the GitHub App token (${result.status}${reason})`);
  }
  const renewAtMs = Math.min(
    Date.parse(result.expiresAt) - RENEW_BEFORE_MS,
    Date.now() + MAX_TOKEN_AGE_MS
  );
  cached = { token: result.token, renewAtMs };
  return result.token;
}

/** Every runtime but a confirmed Vercel production deployment keeps the environment value. */
async function environmentToken(): Promise<string> {
  const token = await readServerSecret('GITHUB_ADMIN_STATS_TOKEN');
  if (!token) {
    throw new Error('Missing env var GITHUB_ADMIN_STATS_TOKEN; required for admin GitHub stats.');
  }
  return token;
}

export async function getGitHubAdminStatsToken(): Promise<string> {
  if (!isConfirmedProductionRuntime()) return await environmentToken();
  if (STS_URL !== STS_ISSUERS.production) {
    throw new Error('STS_URL is not the production STS issuer this deployment mints from');
  }
  if (cached !== null && Date.now() < cached.renewAtMs) return cached.token;
  // One mint per instance: concurrent reads wait for the same answer, and a failure is shared.
  minting ??= mintFromSts().finally(() => {
    minting = null;
  });
  return await minting;
}

/**
 * Drops the exact installation token GitHub refused. A concurrent mint may already have replaced
 * it, so this compares the token instead of clearing whatever is cached: evicting a newer working
 * token would mint once per read and spend the policy's hourly mints.
 */
function invalidateCachedToken(refusedToken: string): boolean {
  if (cached === null || cached.token !== refusedToken) return false;
  cached = null;
  return true;
}

/**
 * Runs one GitHub request with the admin stats token. A 401 means GitHub refused the token itself
 * (a revoked installation token answers 401 before its hour is over), so the request repeats once
 * with a fresh token. Any other status, a 403 included, reaches the caller untouched: GitHub uses
 * 403 for a missing permission or a rate limit, where a new token changes nothing and would spend
 * the policy's hourly mints.
 */
export async function withGitHubAdminStatsToken(
  request: (token: string) => Promise<Response>
): Promise<Response> {
  const token = await getGitHubAdminStatsToken();
  const response = await request(token);
  if (response.status !== 401 || !invalidateCachedToken(token)) return response;
  await response.body?.cancel();
  return await request(await getGitHubAdminStatsToken());
}
