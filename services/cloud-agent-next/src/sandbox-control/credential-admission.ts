import type { AllocationState } from '../control-plane/sandbox/allocation.js';
import type { AgentSandboxProvider } from '../types.js';

export type CredentialAuthority = {
  userId: string;
  orgId?: string;
  sandboxId: string;
  provider: AgentSandboxProvider;
  outboundContainerId?: string;
  preparedAt: number;
  expiresAt: number;
  members: readonly { sessionId: string }[];
};

export type CredentialAdmissionContext<G extends CredentialAuthority> = {
  sandboxId: string;
  ownerId: string | null;
  provider: AgentSandboxProvider;
  containmentEnabled: boolean;
  allocation: Pick<AllocationState, 'kind' | 'allocationId' | 'providerRef'>;
  outboundContainerId: string | null;
  grants: readonly G[];
  liveSessionIds: readonly string[];
  organizationId?: string;
  identityBinding: string;
  available: boolean;
};

export type CredentialAdmissionDenial = {
  ok: false;
  status: 401 | 403 | 503;
  code: string;
  retryAfter?: number;
};
export type CredentialIdentityVerification =
  | { ok: true; isCurrent: () => boolean }
  | CredentialAdmissionDenial;
export type CredentialAdmissionDependencies<
  G extends CredentialAuthority,
  C extends CredentialAdmissionContext<G> = CredentialAdmissionContext<G>,
> = {
  serial: <T>(operation: () => Promise<T>) => Promise<T>;
  readContext: () => Promise<C>;
  authenticate: (context: C) => Promise<CredentialIdentityVerification>;
  grantAdmitted: (grant: G) => boolean;
  now?: () => number;
};

export function isLiveCredentialContext(
  context: CredentialAdmissionContext<CredentialAuthority>
): boolean {
  return (
    context.available &&
    context.containmentEnabled &&
    context.ownerId !== null &&
    context.outboundContainerId !== null &&
    context.allocation.allocationId !== null &&
    context.allocation.providerRef !== null &&
    context.allocation.kind !== 'stopped' &&
    context.allocation.kind !== 'stopping'
  );
}

export function sameCredentialAllocation(
  current: CredentialAdmissionContext<CredentialAuthority>,
  initial: CredentialAdmissionContext<CredentialAuthority>
): boolean {
  return (
    isLiveCredentialContext(current) &&
    current.sandboxId === initial.sandboxId &&
    current.ownerId === initial.ownerId &&
    current.provider === initial.provider &&
    current.outboundContainerId === initial.outboundContainerId &&
    current.organizationId === initial.organizationId &&
    current.identityBinding === initial.identityBinding &&
    current.allocation.allocationId === initial.allocation.allocationId &&
    current.allocation.providerRef === initial.allocation.providerRef
  );
}

/** The grants of the context that admit a request now. */
export function activeCredentialGrants<G extends CredentialAuthority>(
  context: CredentialAdmissionContext<G>,
  now: number,
  grantAdmitted: (grant: G) => boolean
): G[] {
  return context.grants.filter(
    grant =>
      grantAdmitted(grant) &&
      grant.userId === context.ownerId &&
      grant.sandboxId === context.sandboxId &&
      grant.provider === context.provider &&
      grant.outboundContainerId === context.outboundContainerId &&
      grant.preparedAt <= now &&
      grant.expiresAt > now &&
      grant.members.some(member => context.liveSessionIds.includes(member.sessionId)) &&
      (context.organizationId === undefined || grant.orgId === context.organizationId)
  );
}

export type CredentialAdmissionOpen<
  G extends CredentialAuthority,
  C extends CredentialAdmissionContext<G> = CredentialAdmissionContext<G>,
> = {
  context: C;
  identity: Extract<CredentialIdentityVerification, { ok: true }>;
};

/** Opens an admission after checking the live allocation and a current identity. */
export async function openCredentialAdmission<
  G extends CredentialAuthority,
  C extends CredentialAdmissionContext<G>,
>(deps: CredentialAdmissionDependencies<G, C>): Promise<CredentialAdmissionOpen<G, C> | null> {
  const context = await deps.serial(deps.readContext);
  if (!isLiveCredentialContext(context)) return null;
  const identity = await deps.authenticate(context);
  if (!identity.ok || !identity.isCurrent()) return null;
  return { context, identity };
}

/** Confirms the same live allocation and identity before releasing a credential. */
export async function confirmCredentialAdmission<
  G extends CredentialAuthority,
  C extends CredentialAdmissionContext<G>,
  T,
>(
  deps: CredentialAdmissionDependencies<G, C>,
  admission: CredentialAdmissionOpen<G, C>,
  use: (context: C) => T | Promise<T>
): Promise<T | null> {
  return deps.serial(async () => {
    const current = await deps.readContext();
    if (!sameCredentialAllocation(current, admission.context) || !admission.identity.isCurrent())
      return null;
    return use(current);
  });
}
