import { awsRoleArnAccountId } from '@kilocode/worker-utils/aws-byoc';
import { STANDARD_SCM_HOSTS } from '@kilocode/worker-utils/scm-capability-contract';
import { awsEc2Ref, type AwsEc2Egress } from '../sandbox-control/aws-ec2-lifecycle.js';
import { buildNativeEgressAllowlist } from '../sandbox-control/egress-policy.js';
import { doCapabilityArgs } from '../do-capability.js';
import type { Env } from '../types.js';

/** What the allocation may reach. A build grant routes its audit and SCM requests to the build. */
export type AwsStackProxyEgressPolicy = {
  allowlist?: readonly string[];
  audit: boolean;
  /** The proxy terminates TLS for these hosts and replaces network secret placeholders. */
  networkSecretHosts?: readonly string[];
  build?: { environmentId: string; buildId: string };
};

/** Resolves a valid AWS IAM role ARN to its 12-digit account ID, failing closed otherwise. */
export function awsStackProxyRoleAccountId(roleArn: string): string {
  const accountId = awsRoleArnAccountId(roleArn);
  if (!accountId) throw new Error('Invalid AWS role ARN');
  return accountId;
}

/**
 * Grants and revokes one allocation's egress at its stack's proxy. The proxy intercepts every
 * standard SCM host and asks the grant's owner per request, so the grant never changes mid-allocation.
 */
export function awsStackProxyEgress(env: Env, policy: AwsStackProxyEgressPolicy): AwsEc2Egress {
  return {
    async grant(workspace) {
      // Fail closed before compiling an allowlist or calling the stack proxy DO.
      const accountId = awsStackProxyRoleAccountId(workspace.config.roleArn);
      const allowlist =
        policy.allowlist === undefined
          ? undefined
          : buildNativeEgressAllowlist({
              env,
              allowlist: policy.allowlist,
              networkSecretHosts: policy.networkSecretHosts,
              providerRoutingTargets: [],
            });
      const { installation } = workspace.config;
      const capability = await doCapabilityArgs(env, 'AwsStackProxy', 'grant', installation);
      await env.AWS_STACK_PROXY.getByName(installation).grant(
        { region: workspace.config.region, accountId },
        {
          address: workspace.privateIp,
          instanceId: workspace.instanceId,
          sandboxId: workspace.sandboxId,
          allocationId: workspace.allocation.id,
          allocationRef: awsEc2Ref(workspace),
          ...(allowlist === undefined ? {} : { allowlist }),
          audit: policy.audit,
          interceptedHosts: [...STANDARD_SCM_HOSTS],
          ...(policy.networkSecretHosts?.length
            ? { networkSecretHosts: [...policy.networkSecretHosts] }
            : {}),
          ...(policy.build ? { build: policy.build } : {}),
        },
        ...capability
      );
    },
    async revoke(workspace) {
      const { installation } = workspace.config;
      return env.AWS_STACK_PROXY.getByName(installation).revoke(
        workspace.privateIp,
        workspace.allocation.id,
        ...(await doCapabilityArgs(env, 'AwsStackProxy', 'revoke', installation))
      );
    },
  };
}
