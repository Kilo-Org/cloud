import {
  sameAwsEc2StackIdentity,
  type AwsEc2ByocConfiguration,
} from '@kilocode/worker-utils/aws-ec2';
import { awsEc2Ref, type AwsEc2Workspace } from '../sandbox-control/aws-ec2-lifecycle.js';
import { resolveAwsEc2ByocConfiguration } from '../byoc/aws-credential-resolver.js';
import type { ByocSource } from '../byoc/owner.js';
import {
  type ScopedScmGrant,
  type ScopedScmAdmissionContext,
  type ScopedScmAdmissionDependencies,
} from '../scm-broker/scoped-admission.js';
import type { Env } from '../types.js';
import { AwsEgressAdmissionError as AdmissionFailure } from './aws-egress-error.js';

/**
 * The stack proxy DO vouches for a request with its grant row: the proxy proved its instance role,
 * and the sandbox address it saw maps to this instance and allocation.
 */
export type AwsEgressProof = { instanceId: string; allocationId: string };
export type AwsScopedEgressContext<G extends ScopedScmGrant> = ScopedScmAdmissionContext<G> & {
  byoc?: ByocSource;
  ec2?: AwsEc2Workspace | null;
  allowlist?: readonly string[];
  audit: boolean;
};
/** Bounds one admission; the owner's context is read again before the decision is used. */
const ADMISSION_WINDOW_MS = 60_000;

function issuedEc2<G extends ScopedScmGrant, C extends AwsScopedEgressContext<G>>(
  context: C
): context is C & {
  byoc: ByocSource;
  ec2: AwsEc2Workspace & { instanceId: string; allocation: { granted: true } };
} {
  const workspace = context.ec2;
  return Boolean(
    context.available &&
    context.provider === 'aws-ec2' &&
    context.containmentEnabled &&
    context.ownerId &&
    context.byoc &&
    (context.byoc.userId === undefined || context.byoc.userId === context.ownerId) &&
    context.allocation.active &&
    workspace &&
    workspace.instanceId &&
    workspace.allocation.granted &&
    (workspace.phase === 'starting' || workspace.phase === 'active') &&
    context.allocation.allocationId === workspace.allocation.id &&
    context.allocation.providerRef === awsEc2Ref(workspace)
  );
}

function binding<G extends ScopedScmGrant>(context: AwsScopedEgressContext<G>) {
  return JSON.stringify([
    context.sandboxId,
    context.ownerId,
    context.provider,
    context.containmentEnabled,
    context.allocation.allocationId,
    context.allocation.providerRef,
    context.byoc,
    context.ec2?.config,
    context.ec2?.allocation.granted,
    context.ec2?.instanceId,
    context.identityBinding,
  ]);
}

/** Owns AWS identity only. Shared SCM admission remains the owner of repository and credential rules. */
export function createAwsEgressIdentity<
  G extends ScopedScmGrant,
  C extends AwsScopedEgressContext<G>,
>(deps: {
  env: Env;
  serial: ScopedScmAdmissionDependencies<G, C>['serial'];
  readContext: () => Promise<C>;
  resolveEc2Configuration?: (source: ByocSource) => Promise<AwsEc2ByocConfiguration>;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  type BoundContext = C & { organizationId: string | undefined; identityBinding: string };
  const readContext = async (): Promise<BoundContext> => {
    const context = await deps.readContext();
    return {
      ...context,
      organizationId: context.byoc?.organizationId,
      identityBinding: binding(context),
    };
  };
  type Authenticated = { expiresAt: number; initialBinding: string };
  async function authenticate(context: C, proof: AwsEgressProof): Promise<Authenticated> {
    if (!issuedEc2(context)) throw new AdmissionFailure(403, 'allocation_unavailable');
    const workspace = context.ec2;
    if (
      proof?.instanceId !== workspace.instanceId ||
      proof.allocationId !== workspace.allocation.id
    )
      throw new AdmissionFailure(401, 'invalid_identity');
    const configuration = await (
      deps.resolveEc2Configuration ?? resolveAwsEc2ByocConfiguration.bind(null, deps.env)
    )(context.byoc);
    if (!sameAwsEc2StackIdentity(configuration, workspace.config))
      throw new AdmissionFailure(403, 'connection_changed');
    return { expiresAt: now() + ADMISSION_WINDOW_MS, initialBinding: binding(context) };
  }
  /**
   * Re-reads the owner's context and fails unless the admission still holds. It does not
   * serialize, so a caller already inside the serial queue uses it directly before its decision.
   */
  async function current(identity: Authenticated) {
    const context = await readContext();
    if (
      !issuedEc2(context) ||
      binding(context) !== identity.initialBinding ||
      identity.expiresAt <= now()
    )
      throw new AdmissionFailure(403, 'allocation_unavailable');
    return context;
  }
  async function accepted<T>(
    proof: AwsEgressProof,
    operation: (
      context: BoundContext,
      identity: Awaited<ReturnType<typeof authenticate>>
    ) => Promise<T>
  ) {
    const initial = await deps.serial(readContext);
    const identity = await authenticate(initial, proof);
    return withCurrent(identity, context => operation(context, identity));
  }
  function withCurrent<T>(
    identity: Awaited<ReturnType<typeof authenticate>>,
    action: (context: BoundContext) => T | Promise<T>
  ) {
    return deps.serial(async () => action(await current(identity)));
  }
  return { authenticate, current, accepted, withCurrent, readContext, serial: deps.serial, now };
}
export type AwsEgressIdentity<
  G extends ScopedScmGrant,
  C extends AwsScopedEgressContext<G>,
> = ReturnType<typeof createAwsEgressIdentity<G, C>>;
