import type { AwsStackProxyWorkerMessage } from '@kilocode/worker-utils/aws-stack-proxy';
import { isAllowedEgressUrl } from '@kilocode/worker-utils/egress-allowlist';
import { matchNetworkSecret } from '../network-secrets/admission.js';
import type { SessionCredentialGrant } from '../sandbox-control/session-credentials.js';
import type { NetworkSecretGrant } from '../network-secrets/grants.js';
import { activeScopedScmGrants } from '../scm-broker/scoped-admission.js';
import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import type {
  AwsEgressIdentity,
  AwsEgressProof,
  AwsScopedEgressContext,
} from './aws-egress-identity.js';
import { awsEgressFailure } from './aws-egress-error.js';

export type AwsNetworkSecretRequest = { credential: string; url: string; method: string };
export type AwsNetworkSecretDecision = Extract<
  AwsStackProxyWorkerMessage,
  { type: 'secret_result' }
>['result'];

/**
 * Decides one placeholder that an EC2 sandbox sent through its stack proxy. The proxy accepts any
 * well-formed alias, so this is the only check: the alias must belong to this sandbox, a live grant
 * must hold it, and the target must fit the secret and the current egress policy. The answer is a
 * parameter version in the requesting stack, never the value.
 */
export async function admitAwsNetworkSecret<
  C extends AwsScopedEgressContext<SessionCredentialGrant>,
>(
  deps: {
    identity: AwsEgressIdentity<SessionCredentialGrant, C>;
    memberIds: (grant: SessionCredentialGrant) => readonly string[];
    excludedUrls: readonly string[];
  },
  proof: AwsEgressProof,
  request: AwsNetworkSecretRequest
): Promise<AwsNetworkSecretDecision> {
  const unknown = { kind: 'unknown' } as const;
  const alias = parseControlPlaneCredential(request.credential);
  if (alias?.purpose !== 'secret') return unknown;
  try {
    return await deps.identity.accepted(proof, async context => {
      if (alias.sandboxId !== context.sandboxId || !context.ec2) return unknown;
      const grants = activeScopedScmGrants(context, deps.identity.now(), deps.memberIds);
      const match = matchNetworkSecret(grants, request.credential, deps.excludedUrls, request.url);
      if (match === null) return unknown;
      if ('type' in match) return { kind: 'denied', key: match.key, reason: match.reason };
      const { secret } = match;
      // A Worker envelope never reaches an EC2 stack, and a reference never leaves its own stack.
      if (!('aws' in secret) || secret.aws.installation !== context.ec2.config.installation)
        return unknown;
      if (
        context.allowlist !== undefined &&
        !isAllowedEgressUrl(new URL(request.url), context.allowlist)
      )
        return { kind: 'denied', key: secret.key, reason: 'policy_denied' };
      return {
        kind: 'resolved',
        secret: {
          key: secret.key,
          allowedHosts: secret.allowedHosts,
          locations: secret.locations,
          aws: secret.aws,
        },
      };
    });
  } catch (error) {
    const failure = awsEgressFailure(error);
    return failure.status === 503 ? { kind: 'unavailable', retryable: true } : unknown;
  }
}

/**
 * Resolves a placeholder held by the workspace's own grant, for a workspace
 * that has no chat session. The EC2 identity and egress policy rules are the
 * same as for a session grant; only the grant owner differs.
 */
export async function admitAwsWorkspaceNetworkSecret<
  C extends AwsScopedEgressContext<SessionCredentialGrant>,
>(
  deps: {
    identity: AwsEgressIdentity<SessionCredentialGrant, C>;
    excludedUrls: readonly string[];
    workspace(): { grants: NetworkSecretGrant[]; memberId: string } | null;
  },
  proof: AwsEgressProof,
  request: AwsNetworkSecretRequest
): Promise<AwsNetworkSecretDecision> {
  const unknown = { kind: 'unknown' } as const;
  const alias = parseControlPlaneCredential(request.credential);
  if (alias?.purpose !== 'secret') return unknown;
  try {
    return await deps.identity.accepted(proof, async context => {
      if (alias.sandboxId !== context.sandboxId || !context.ec2) return unknown;
      const workspace = deps.workspace();
      if (workspace === null) return unknown;
      const match = matchNetworkSecret(
        [
          {
            userId: context.ownerId ?? '',
            sandboxId: context.sandboxId,
            provider: context.provider,
            outboundContainerId: context.outboundContainerId ?? '',
            preparedAt: 0,
            expiresAt: Number.MAX_SAFE_INTEGER,
            members: [{ sessionId: workspace.memberId }],
            networkSecrets: workspace.grants,
          },
        ],
        request.credential,
        deps.excludedUrls,
        request.url
      );
      if (match === null) return unknown;
      if ('type' in match) return { kind: 'denied', key: match.key, reason: match.reason };
      const { secret } = match;
      if (!('aws' in secret) || secret.aws.installation !== context.ec2.config.installation)
        return unknown;
      if (
        context.allowlist !== undefined &&
        !isAllowedEgressUrl(new URL(request.url), context.allowlist)
      ) {
        return { kind: 'denied', key: secret.key, reason: 'policy_denied' };
      }
      return {
        kind: 'resolved',
        secret: {
          key: secret.key,
          allowedHosts: secret.allowedHosts,
          locations: secret.locations,
          aws: secret.aws,
        },
      };
    });
  } catch (error) {
    const failure = awsEgressFailure(error);
    return failure.status === 503 ? { kind: 'unavailable', retryable: true } : unknown;
  }
}
