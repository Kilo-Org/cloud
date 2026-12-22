import 'server-only';
import {
  GitHubIdentityPreconditionSchema,
  type GitHubIdentityPrecondition,
} from '@kilocode/db/github-identity';

import { z } from 'zod';
import { githubUserAuthorizationPkceRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  consumeGitHubPkceOAuthState,
  createGitHubPkceOAuthState,
  type GitHubPkceOAuthStateFailure,
} from '@/lib/integrations/github/pkce-oauth-state';

const STATE_PREFIX = 'github-user-authorization:';
const StatePayloadSchema = z.object({
  verifierRef: z.string().min(1),
  expected: GitHubIdentityPreconditionSchema,
});

export type GitHubUserAuthorizationState = {
  state: string;
  codeChallenge: string;
};

export async function createGitHubUserAuthorizationState(
  userId: string,
  expected: GitHubIdentityPrecondition
): Promise<GitHubUserAuthorizationState> {
  return await createGitHubPkceOAuthState({
    prefix: STATE_PREFIX,
    userId,
    redisKey: githubUserAuthorizationPkceRedisKey,
    storageMessage: 'GitHub user authorization requires configured transient state storage',
    payload: verifierRef => ({ verifierRef, expected }),
  });
}

export type GitHubUserAuthorizationStateResult =
  | { status: 'consumed'; codeVerifier: string; expected: GitHubIdentityPrecondition }
  | GitHubPkceOAuthStateFailure;

export async function consumeGitHubUserAuthorizationState(
  state: string | null,
  sessionUserId: string
): Promise<GitHubUserAuthorizationStateResult> {
  const result = await consumeGitHubPkceOAuthState({
    prefix: STATE_PREFIX,
    state,
    userId: sessionUserId,
    redisKey: githubUserAuthorizationPkceRedisKey,
    parse: value => StatePayloadSchema.safeParse(value).data ?? null,
  });
  if (result.status !== 'consumed') return result;
  const { codeVerifier, payload } = result;
  return { status: 'consumed', codeVerifier, expected: payload.expected };
}
