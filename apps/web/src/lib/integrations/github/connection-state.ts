import 'server-only';

import { z } from 'zod';
import { githubConnectionPkceRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { consumeGitHubPkceOAuthState, createGitHubPkceOAuthState } from './pkce-oauth-state';

const PREFIX = 'github-connection:';
const Payload = z.object({
  attemptId: z.uuid(),
  stage: z.enum(['discover', 'confirm']),
  verifierRef: z.string().min(1),
  selectedInstallationId: z.string().optional(),
});

export async function createGitHubConnectionOAuthState(
  input:
    | { attemptId: string; userId: string; stage: 'discover' }
    | {
        attemptId: string;
        userId: string;
        stage: 'confirm';
        selectedInstallationId: string;
      }
) {
  return await createGitHubPkceOAuthState({
    prefix: PREFIX,
    userId: input.userId,
    redisKey: githubConnectionPkceRedisKey,
    storageMessage: 'GitHub connection requires configured transient state storage',
    payload: verifierRef => ({
      attemptId: input.attemptId,
      stage: input.stage,
      verifierRef,
      ...(input.stage === 'confirm'
        ? { selectedInstallationId: input.selectedInstallationId }
        : {}),
    }),
  });
}

export async function consumeGitHubConnectionOAuthState(state: string | null, userId: string) {
  const result = await consumeGitHubPkceOAuthState({
    prefix: PREFIX,
    state,
    userId,
    redisKey: githubConnectionPkceRedisKey,
    parse: value => Payload.safeParse(value).data ?? null,
  });
  if (result.status !== 'consumed') return null;
  return { ...result.payload, codeVerifier: result.codeVerifier };
}
