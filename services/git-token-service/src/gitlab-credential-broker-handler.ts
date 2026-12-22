import { z } from 'zod';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { GitLabCredentialBroker } from './gitlab-credential-broker.js';
import { GitLabCredentialCrypto } from './gitlab-credential-crypto.js';
import {
  GitLabCredentialService,
  type GitLabCredentialActor,
} from './gitlab-credential-service.js';
import { DrizzleGitLabCredentialStore } from './gitlab-credential-store.js';
import { GitLabOAuthCredentialRefresher } from './gitlab-oauth-credential-refresher.js';

export const GitLabCredentialBrokerRequestSchema = z.discriminatedUnion('credential', [
  z
    .object({
      credential: z.literal('integration'),
      integrationId: z.uuid(),
    })
    .strict(),
  z
    .object({
      credential: z.literal('project-exact'),
      integrationId: z.uuid(),
      projectId: z.string().regex(/^[1-9][0-9]*$/),
    })
    .strict(),
]);

export type GitLabCredentialBrokerRequest = z.infer<typeof GitLabCredentialBrokerRequestSchema>;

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
  options: { includeIdentity?: boolean; unenrolledFallback?: boolean; enrollment?: boolean } = {}
) {
  const {
    includeIdentity = false,
    unenrolledFallback = options.unenrolledFallback === true,
    enrollment = options.enrollment === true,
  } = options;
  // A project-exact read without a workflow grant is an unenrolled STS fallback and must always
  // carry the forge-grant absence check and markUsed fence. Only a request carrying the signed
  // enrollment intent is exempt, and callers cannot opt a fallback request out of the fence.
  const effectiveUnenrolledFallback =
    unenrolledFallback ||
    (!enrollment && workflowGrantId === undefined && selector.credential === 'project-exact');
  const result = await createGitLabCredentialBroker(env, ctx).resolveCredential(
    actor,
    selector,
    workflowGrantId,
    { unenrolledFallback: effectiveUnenrolledFallback }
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
