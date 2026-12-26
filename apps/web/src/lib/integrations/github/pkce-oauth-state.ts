import 'server-only';

import { createHash, randomBytes } from 'node:crypto';
import {
  createOAuthState,
  OAUTH_STATE_TTL_SECONDS,
  verifyOAuthStateDetailed,
  type OAuthStateVerificationResult,
} from '@/lib/integrations/oauth-state';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';

type InvalidReason =
  | Extract<OAuthStateVerificationResult, { status: 'invalid' }>['reason']
  | 'user_mismatch'
  | 'flow_mismatch'
  | 'payload_invalid'
  | 'verifier_missing';

export type GitHubPkceOAuthStateFailure =
  | { status: 'invalid'; reason: InvalidReason }
  | { status: 'storage_error'; reason: 'storage_unavailable' };

type CommonOptions = { prefix: string; userId: string; redisKey: (ref: string) => string };
type VerifyOptions<TPayload extends { verifierRef: string }> = CommonOptions & {
  state: string | null;
  parse: (value: unknown) => TPayload | null;
};

export async function createGitHubPkceOAuthState<TPayload extends { verifierRef: string }>(
  opts: CommonOptions & { storageMessage: string; payload: (ref: string) => TPayload }
) {
  const verifier = randomBytes(32).toString('base64url');
  const verifierRef = randomBytes(16).toString('base64url');
  const redis = await getRedisClient();
  const stored = await redis.set(opts.redisKey(verifierRef), verifier, {
    ex: OAUTH_STATE_TTL_SECONDS + 5,
  });
  if (!stored) throw new Error(opts.storageMessage);
  const encoded = Buffer.from(JSON.stringify(opts.payload(verifierRef))).toString('base64url');
  return {
    state: await createOAuthState(`${opts.prefix}${encoded}`, opts.userId, undefined, {
      provider: 'github',
    }),
    codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
  };
}

export async function verifyGitHubPkceOAuthState<TPayload extends { verifierRef: string }>(
  opts: VerifyOptions<TPayload>
): Promise<{ status: 'verified'; payload: TPayload } | GitHubPkceOAuthStateFailure> {
  const verified = await verifyOAuthStateDetailed(opts.state);
  if (verified.status === 'invalid') return verified;
  if (verified.state.provider !== 'github') return { status: 'invalid', reason: 'flow_mismatch' };
  if (verified.state.userId !== opts.userId) return { status: 'invalid', reason: 'user_mismatch' };
  if (!verified.state.owner.startsWith(opts.prefix))
    return { status: 'invalid', reason: 'flow_mismatch' };
  try {
    const decoded = JSON.parse(
      Buffer.from(verified.state.owner.slice(opts.prefix.length), 'base64url').toString('utf8')
    );
    const parsed = opts.parse(decoded);
    if (parsed === null) return { status: 'invalid', reason: 'payload_invalid' };
    return { status: 'verified', payload: parsed };
  } catch {
    return { status: 'invalid', reason: 'payload_invalid' };
  }
}

export async function consumeGitHubPkceOAuthState<TPayload extends { verifierRef: string }>(
  opts: VerifyOptions<TPayload>
): Promise<
  { status: 'consumed'; payload: TPayload; codeVerifier: string } | GitHubPkceOAuthStateFailure
> {
  const verified = await verifyGitHubPkceOAuthState(opts);
  if (verified.status !== 'verified') return verified;
  try {
    const redis = await getRedisClient();
    const codeVerifier = await redis.getdel<string>(opts.redisKey(verified.payload.verifierRef));
    if (!codeVerifier) return { status: 'invalid', reason: 'verifier_missing' };
    return { status: 'consumed', payload: verified.payload, codeVerifier };
  } catch {
    return { status: 'storage_error', reason: 'storage_unavailable' };
  }
}
