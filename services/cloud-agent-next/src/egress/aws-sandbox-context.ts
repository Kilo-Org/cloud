/** This module owns AWS sandbox egress context assembly and its session and workspace admission. */
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import type { Env } from '../types.js';
import type { ByocSource } from '../byoc/owner.js';
import { readAwsEc2EgressWorkspace } from '../control-plane/sandbox/aws-ec2-storage.js';
import type { SessionCredentialGrant } from '../sandbox-control/session-credentials.js';
import type { WorkspaceScmGrant } from '../control-plane/sandbox/workspace-scm-grant.js';
import type { ScopedScmAdmissionDependencies } from '../scm-broker/scoped-admission.js';
import type { NetworkSecretGrant } from '../network-secrets/grants.js';
import {
  sessionScmAdmissionContext,
  sessionScmMemberIds,
  type ScmAdmissionContext,
  type ScmAdmissionDependencies,
} from '../scm-broker/admission.js';
import { buildNativeEgressAllowlist } from '../sandbox-control/egress-policy.js';
import { createAwsScopedEgressAdmission } from './aws-scoped-admission.js';
import type { AwsEgressProof } from './aws-egress-identity.js';
import {
  admitAwsNetworkSecret,
  admitAwsWorkspaceNetworkSecret,
  type AwsNetworkSecretRequest,
} from './aws-network-secret-admission.js';

type SandboxContext = Omit<ScmAdmissionContext, 'available' | 'identityBinding'> & {
  byoc?: ByocSource;
};

/**
 * Session authority retains runtime readiness and live Session DO membership. Workspace authority
 * is the Sandbox DO's own repository grant, bound to the running allocation; both read the same
 * EC2 identity, allowlist and audit policy.
 */
export function createAwsSandboxEgress(deps: {
  env: Env;
  admission: Pick<ScmAdmissionDependencies, 'serial' | 'resolve' | 'persist'>;
  readContext(): Promise<SandboxContext>;
  workspace: {
    /** The workspace grant admission may use on this allocation, or null. */
    grant(allocation: SandboxContext['allocation']): WorkspaceScmGrant | null;
    resolve: ScopedScmAdmissionDependencies<WorkspaceScmGrant>['resolve'];
    persist(grant: WorkspaceScmGrant): void;
  };
  operationStorage: Parameters<typeof readAwsEc2EgressWorkspace>[0];
  readPolicy(): { allowlist?: readonly string[]; audit: boolean };
  /** Kilo and session-sync origins that a network secret may never target. */
  networkSecretExcludedUrls(): readonly string[];
  resolveEc2Configuration?: (source: ByocSource) => Promise<AwsEc2ByocConfiguration>;
  now?: () => number;
}) {
  async function readSandboxContext() {
    const context = await deps.readContext();
    const ec2 =
      context.provider === 'aws-ec2'
        ? await readAwsEc2EgressWorkspace(deps.operationStorage, context.allocation.providerRef)
        : null;
    const policy = deps.readPolicy();
    // The stored request pin stays immutable. Compute-specific routing uses the same allowlist owner.
    const allowlist =
      policy.allowlist === undefined || !ec2
        ? policy.allowlist
        : buildNativeEgressAllowlist({
            env: deps.env,
            allowlist: policy.allowlist,
            providerRoutingTargets: [],
          });
    return {
      ...context,
      available: context.provider === 'aws-ec2',
      identityBinding: 'session',
      ec2,
      audit: policy.audit,
      allowlist,
    };
  }
  async function readContext() {
    return sessionScmAdmissionContext(await readSandboxContext());
  }
  async function readWorkspaceContext() {
    const context = await readSandboxContext();
    const grant = deps.workspace.grant(context.allocation);
    return {
      ...context,
      allocation: {
        ...context.allocation,
        active: context.allocation.kind !== 'stopped' && context.allocation.kind !== 'stopping',
      },
      grants: grant === null ? [] : [grant],
      liveMemberIds: grant === null ? [] : [grant.workspaceId],
    };
  }
  const admission = createAwsScopedEgressAdmission<
    SessionCredentialGrant,
    Awaited<ReturnType<typeof readContext>>
  >({
    env: deps.env,
    ...deps.admission,
    readContext,
    memberIds: sessionScmMemberIds,
    resolveEc2Configuration: deps.resolveEc2Configuration,
    now: deps.now,
  });
  const workspaceAdmission = createAwsScopedEgressAdmission<
    WorkspaceScmGrant,
    Awaited<ReturnType<typeof readWorkspaceContext>>
  >({
    env: deps.env,
    serial: deps.admission.serial,
    readContext: readWorkspaceContext,
    resolve: request => deps.workspace.resolve(request),
    persist: grant => deps.workspace.persist(grant),
    memberIds: grant => [grant.workspaceId],
    resolveEc2Configuration: deps.resolveEc2Configuration,
    now: deps.now,
  });
  return {
    ...admission,
    /** Admits a request that the workspace grant claims; the caller routes each request once. */
    admitWorkspaceScm: workspaceAdmission.admitScm,
    resolveNetworkSecret: (proof: AwsEgressProof, request: AwsNetworkSecretRequest) =>
      admitAwsNetworkSecret(
        {
          identity: admission.identity,
          memberIds: sessionScmMemberIds,
          excludedUrls: deps.networkSecretExcludedUrls(),
        },
        proof,
        request
      ),
    resolveWorkspaceNetworkSecret: (
      proof: AwsEgressProof,
      request: AwsNetworkSecretRequest,
      workspace: () => { grants: NetworkSecretGrant[]; memberId: string } | null
    ) =>
      admitAwsWorkspaceNetworkSecret(
        {
          identity: admission.identity,
          excludedUrls: deps.networkSecretExcludedUrls(),
          workspace,
        },
        proof,
        request
      ),
  };
}
