import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { SignJWT, importPKCS8 } from 'jose';
import { z } from 'zod';
import { KILO_BENCH_APP_SECRET, VERIFIER_RETRY_AFTER_SECONDS } from '../constants';
import type { Env, StsConfig } from '../env';
import { InfisicalClient } from '../infisical/client';
import { signManagerAssertion } from '../infisical/sign-manager-assertion';
import { KILO_BENCH_READ_GRANT, type Policy } from '../policy/schema';

export const KILO_BENCH_TOKEN_PATH = '/v1/ci/kilo-bench-token';
const REPOSITORY_ID = 1160413907;
const TOKEN_MAX_AGE_MS = 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5000;
const GITHUB_RESPONSE_MAX_BYTES = 32 * 1024;
const ID = z.string().regex(/^[1-9][0-9]{0,19}$/);
const AppCredential = z.strictObject({
  appId: ID,
  installationId: ID,
  privateKey: z.string().min(1),
});
const EmptyRequest = z.strictObject({});
const InstallationReply = z.object({
  token: z.string().regex(/^[A-Za-z0-9._-]{1,2048}$/),
  expires_at: z.iso.datetime(),
  repository_selection: z.literal('selected'),
  repositories: z.tuple([
    z.object({ id: z.literal(REPOSITORY_ID), full_name: z.literal('Kilo-Org/kilo-bench') }),
  ]),
  permissions: z.strictObject({
    contents: z.literal('read'),
    metadata: z.literal('read').optional(),
  }),
});

/** An App assertion and private key both stay at STS. GitHub selects the single read-only repo. */
async function mintKiloBenchToken(credential: string) {
  const parsed = AppCredential.safeParse(JSON.parse(credential));
  if (!parsed.success) return null;
  const { appId, installationId, privateKey } = parsed.data;
  const issuedAt = Math.floor(Date.now() / 1000);
  const key = await importPKCS8(privateKey, 'RS256');
  const assertion = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(appId)
    .setIssuedAt(issuedAt - 60)
    .setExpirationTime(issuedAt + 540)
    .sign(key);
  const endpoint = `https://api.github.com/app/installations/${installationId}/access_tokens`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${assertion}`,
      'content-type': 'application/json',
      'user-agent': 'kilo-sts',
      'x-github-api-version': '2022-11-28',
    },
    body: JSON.stringify({ repository_ids: [REPOSITORY_ID], permissions: { contents: 'read' } }),
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status !== 201) {
    await response.body?.cancel();
    return null;
  }
  if (response.body === null) return null;
  const body = await readBoundedStream(response.body, GITHUB_RESPONSE_MAX_BYTES);
  if (!body.ok) return null;
  const reply = InstallationReply.safeParse(JSON.parse(new TextDecoder().decode(body.bytes)));
  if (!reply.success) return null;
  const { token, expires_at } = reply.data;
  const now = Date.now();
  const expiry = Date.parse(expires_at);
  return expiry > now && expiry <= now + TOKEN_MAX_AGE_MS + CLOCK_SKEW_MS
    ? { token, expires_at }
    : null;
}

type BenchTokenResult =
  | { status: 'issued'; token: string; expires_at: string }
  | { status: 'denied'; reason: 'identity_rejected' }
  | { status: 'unavailable'; retryAfterSeconds: number }
  | { status: 'invalid_request' };

export async function serveKiloBenchToken(
  env: Env,
  config: StsConfig,
  policy: Policy | null,
  request: unknown
): Promise<BenchTokenResult> {
  if (!policy?.dynamic.some(entry => entry.grant === KILO_BENCH_READ_GRANT)) {
    return { status: 'denied', reason: 'identity_rejected' };
  }
  if (!EmptyRequest.safeParse(request).success) return { status: 'invalid_request' };
  let stage: 'manager' | 'github' = 'manager';
  try {
    const manager = new InfisicalClient(config.manager, () => signManagerAssertion(env, config));
    const credential = await manager.readMintingSecret(KILO_BENCH_APP_SECRET);
    if (credential.status === 'ok') {
      stage = 'github';
      const token = await mintKiloBenchToken(credential.value);
      if (token !== null) return { status: 'issued', ...token };
    }
  } catch {
    // Neither a manager error nor a GitHub error is safe to echo.
  }
  console.warn('sts: kilo-bench installation token unavailable', { stage });
  return { status: 'unavailable', retryAfterSeconds: VERIFIER_RETRY_AFTER_SECONDS };
}
