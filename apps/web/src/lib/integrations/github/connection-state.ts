import 'server-only';

import { z } from 'zod';
import { githubConnectionPkceRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  consumeGitHubPkceOAuthState,
  createGitHubPkceOAuthState,
  verifyGitHubPkceOAuthState,
  type GitHubPkceOAuthStateFailure,
} from './pkce-oauth-state';

const PREFIX = 'github-connection:';
const Payload = z.object({
  attemptId: z.uuid(),
  stage: z.enum(['discover', 'confirm']),
  verifierRef: z.string().min(1),
  selectedInstallationId: z.string().optional(),
});

export async function createGitHubConnectionOAuthState(input: {
  attemptId: string;
  userId: string;
  stage: 'discover' | 'confirm';
}) {
  return await createGitHubPkceOAuthState({
    prefix: PREFIX,
    userId: input.userId,
    redisKey: githubConnectionPkceRedisKey,
    storageMessage: 'GitHub connection requires configured transient state storage',
    payload: verifierRef => ({
      attemptId: input.attemptId,
      stage: input.stage,
      verifierRef,
    }),
  });
}

const connectionStateOptions = (state: string | null, userId: string) => ({
  prefix: PREFIX,
  state,
  userId,
  redisKey: githubConnectionPkceRedisKey,
  parse: (value: unknown) => Payload.safeParse(value).data ?? null,
});

/**
 * Verifies the signed state payload without deleting its PKCE verifier, so
 * callers can reject a mismatched tenant before any side effect.
 */
export async function verifyGitHubConnectionOAuthState(state: string | null, userId: string) {
  const result = await verifyGitHubPkceOAuthState(connectionStateOptions(state, userId));
  if (result.status !== 'verified') return null;
  return result.payload;
}

export type GitHubConnectionOAuthStateResult =
  | ({ status: 'consumed'; codeVerifier: string } & z.infer<typeof Payload>)
  | GitHubPkceOAuthStateFailure;

export async function consumeGitHubConnectionOAuthState(
  state: string | null,
  userId: string
): Promise<GitHubConnectionOAuthStateResult> {
  const result = await consumeGitHubPkceOAuthState(connectionStateOptions(state, userId));
  if (result.status !== 'consumed') return result;
  return { status: 'consumed', ...result.payload, codeVerifier: result.codeVerifier };
}
