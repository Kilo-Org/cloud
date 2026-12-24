import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { GitLabCredentialBrokerRequest } from '@kilocode/worker-utils/gitlab-credential';
import { GitLabCredentialBroker } from './gitlab-credential-broker.js';
import { GitLabCredentialCrypto } from './gitlab-credential-crypto.js';
import {
  GitLabCredentialService,
  type GitLabCredentialActor,
} from './gitlab-credential-service.js';
import { DrizzleGitLabCredentialStore } from './gitlab-credential-store.js';
import { GitLabOAuthCredentialRefresher } from './gitlab-oauth-credential-refresher.js';

export { GitLabCredentialBrokerRequestSchema } from '@kilocode/worker-utils/gitlab-credential';
export type { GitLabCredentialBrokerRequest };

export function createGitLabCredentialService(
  env: CloudflareEnv,
  ctx?: SecretsExecutionContext
): GitLabCredentialService {
  const crypto = new GitLabCredentialCrypto(env);
  const refresher = new GitLabOAuthCredentialRefresher(env, { crypto }, ctx);
  return new GitLabCredentialService(new DrizzleGitLabCredentialStore(env), crypto, refresher);
}

export function createGitLabCredentialBroker(
  env: CloudflareEnv,
  ctx?: SecretsExecutionContext
): GitLabCredentialBroker {
  const credentialService = createGitLabCredentialService(env, ctx);
  return new GitLabCredentialBroker({
    getEncryptedCredential: (actor, selector, workflowGrantId, options) =>
      credentialService.getCredential(actor, selector, workflowGrantId, options),
    hasProjectCredentialCandidates: (actor, integrationId) =>
      credentialService.hasProjectCredentialCandidates(actor, integrationId),
  });
}

export async function handleGitLabCredentialBrokerRequest(
  env: CloudflareEnv,
  actor: GitLabCredentialActor,
  selector: GitLabCredentialBrokerRequest,
  ctx?: SecretsExecutionContext,
  workflowGrantId?: string,
  options: { includeIdentity?: boolean; unenrolledFallback?: boolean } = {}
) {
  const { includeIdentity = false, unenrolledFallback = false } = options;
  const nonUtsProjectExact =
    workflowGrantId === undefined && selector.credential === 'project-exact';
  const result = await createGitLabCredentialBroker(env, ctx).resolveCredential(
    actor,
    selector,
    workflowGrantId,
    {
      // A non-UTS project-exact read stays inside the pre-enrollment fallback, or the short
      // rollout enrollment lane for an older Web release; the service applies the matching
      // release fence either way.
      unenrolledFallback: unenrolledFallback || nonUtsProjectExact,
      ...(nonUtsProjectExact && !unenrolledFallback ? { enrollmentRead: true } : {}),
    }
  );
  if (result.status !== 'available') return result;
  return {
    status: 'available',
    token: result.token,
    instanceUrl: result.instanceUrl,
    glabIsOAuth2: result.glabIsOAuth2,
    // A rolling deploy: an older Web validates this body with a strict schema that has no
    // identity fields, so they are only sent when the caller negotiates them.
    ...(result.source.type === 'project' && includeIdentity
      ? { credentialId: result.credentialId, credentialVersion: result.credentialVersion }
      : {}),
  } as const;
}
