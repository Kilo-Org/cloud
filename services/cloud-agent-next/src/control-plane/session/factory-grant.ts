import { withTimeout } from '@kilocode/worker-utils';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import {
  RUNTIME_TOKEN_DESTINATIONS,
  type RuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import type { Env } from '../../types.js';
import { verifyFactoryGrant } from '../../v1/factory-workflow.js';

export class FactoryGrantUnavailableError extends Error {
  constructor() {
    super('Factory workflow authorization is temporarily unavailable');
  }
}

export function matchesFactoryGrant(
  metadata: SessionMetadata,
  authorization: RuntimeAuthorization
) {
  const grantId = metadata.auth.factoryGrantId;
  if (grantId !== authorization.bindings.factoryGrantId) return false;
  if (grantId === undefined) return true;
  return (
    authorization.source.admissionSource === 'automation' &&
    authorization.bindings.deviceSessionId === undefined &&
    authorization.resourceId === metadata.identity.sessionId &&
    authorization.userId === metadata.identity.userId &&
    authorization.authorizationUserId === metadata.identity.userId &&
    metadata.identity.orgId !== undefined &&
    metadata.identity.createdOnPlatform === 'sandbox-v1' &&
    authorization.organizationId === metadata.identity.orgId &&
    !metadata.auth.botRuntime &&
    metadata.auth.runtimeCredentialKind === undefined &&
    !metadata.allowSubagentSessions &&
    metadata.parentCloudAgentSessionId === undefined &&
    metadata.repository?.type === 'github' &&
    !metadata.repository.allowUserAuthorization &&
    metadata.repository.token === undefined &&
    metadata.hostedGitHubRepositories === undefined &&
    metadata.profile === undefined &&
    metadata.environment === undefined
  );
}

// Only the session's own delegated runtime tokens may enter the existing credential cache.
export async function validFactoryRuntimeTokens(
  auth: Pick<SessionMetadata['auth'], 'kilocodeToken' | 'runtimeTokens'>,
  authorization: RuntimeAuthorization,
  secret: string
) {
  const tokens = auth.runtimeTokens;
  if (!tokens || tokens['kilo-api'] !== auth.kilocodeToken) return false;
  for (const audience of RUNTIME_TOKEN_DESTINATIONS) {
    const { claims } = await verifyKiloTokenForPolicy(tokens[audience], secret, {
      audience,
      mode: 'required',
    });
    if (
      claims.aud !== audience ||
      claims.tokenPurpose !== 'delegated-workload' ||
      claims.credentialExchange !== false ||
      claims.kiloUserId !== authorization.userId ||
      claims.organizationId !== authorization.organizationId ||
      claims.runtimeAuthorization?.id !== authorization.id ||
      claims.runtimeAuthorization.resourceKind !== authorization.resourceKind ||
      claims.runtimeAuthorization.resourceId !== authorization.resourceId ||
      claims.exp * 1000 > Date.parse(authorization.delegationExpiresAt)
    )
      return false;
  }
  return true;
}

export async function checkFactoryGrant(
  env: Env,
  ctx: DurableObjectState,
  metadata: SessionMetadata | null,
  authorization: RuntimeAuthorization | undefined
): Promise<'allowed' | 'denied' | 'unavailable'> {
  const grantId = metadata?.auth.factoryGrantId;
  const orgId = metadata?.identity.orgId;
  if (
    !grantId ||
    !orgId ||
    metadata.repository?.type !== 'github' ||
    !authorization ||
    authorization.state !== 'active' ||
    !matchesFactoryGrant(metadata, authorization)
  )
    return 'denied';
  try {
    const binding = await withTimeout(
      verifyFactoryGrant(env, { userId: metadata.identity.userId, orgId, grantId }, ctx),
      5_000,
      'Factory workflow verification timed out'
    );
    return binding?.repository === metadata.repository.repo.toLowerCase() &&
      Date.parse(authorization.delegationExpiresAt) > Date.now()
      ? 'allowed'
      : 'denied';
  } catch {
    return 'unavailable';
  }
}
