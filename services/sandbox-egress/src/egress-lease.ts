import type {
  AwsStackProxyEgressCount,
  AwsStackProxyGrant,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { isAllowedEgressUrl } from '@kilocode/worker-utils/egress-allowlist';
import type { EgressAuditRequest } from '@kilocode/worker-utils/egress-audit';

/** The grant fields that egress admission reads. */
export type EgressPolicy = Pick<
  AwsStackProxyGrant,
  | 'sandboxId'
  | 'allocationId'
  | 'allocationRef'
  | 'allowlist'
  | 'audit'
  | 'interceptedHosts'
  | 'networkSecretHosts'
>;

/** The Worker link cannot decide now. Egress that needs a decision fails closed. */
export class ControlPlaneUnavailable extends Error {
  constructor() {
    super('AWS egress control plane unavailable');
    this.name = 'ControlPlaneUnavailable';
  }
}

export type EgressLeaseFailure = Extract<
  AwsStackProxyEgressCount['reason'],
  'grant_connection_limit' | 'grant_unavailable' | 'audit_failed'
>;

/** A lease decision failed for a reason the proxy can count without user data. */
export class EgressLeaseError extends ControlPlaneUnavailable {
  constructor(readonly reason: EgressLeaseFailure) {
    super();
    this.name = 'EgressLeaseError';
  }
}

/**
 * The authority of one admitted connection. Its owner closes the connection when the policy
 * changes in a way that matters. Every method throws when the authority is no longer current.
 */
export type EgressLease = {
  policy(): EgressPolicy;
  /** A managed SCM request reads the current policy here before it is forwarded. */
  refresh(): Promise<EgressPolicy>;
  /** Resolves only after the control plane accepts the row, so audited egress fails closed. */
  audit(row: EgressAuditRequest, signal: AbortSignal): Promise<void>;
  forwardScm(request: Request, signal: AbortSignal): Promise<Response>;
  /** Resolves one network secret placeholder for a request to a bound host. */
  resolveSecret(alias: string, request: Request, signal: AbortSignal): Promise<unknown>;
  release(): void;
};

export type EgressLeases = {
  /** `source` is the client socket's remote address. */
  acquire(
    source: string | undefined,
    hostname: string,
    close: () => void,
    signal: AbortSignal
  ): Promise<EgressLease>;
  close(): void;
};

export function permitted(policy: Pick<EgressPolicy, 'allowlist'>, hostname: string) {
  return (
    policy.allowlist === undefined ||
    isAllowedEgressUrl(new URL(`https://${hostname}/`), policy.allowlist)
  );
}

export function intercepted(policy: Pick<EgressPolicy, 'interceptedHosts'>, hostname: string) {
  return policy.interceptedHosts.includes(hostname);
}

/** A network secret host is TLS-terminated so its placeholders can be replaced. */
export function secretHost(policy: Pick<EgressPolicy, 'networkSecretHosts'>, hostname: string) {
  return policy.networkSecretHosts?.includes(hostname) === true;
}

/**
 * A live connection must close when the new policy would admit it in a different way.
 * Callers must verify both policies belong to the same allocation (`allocationId`, `instanceId`,
 * and `sandboxId`) on the full grants before calling this helper: `EgressPolicy` does not expose
 * `instanceId`, and a grant from a different allocation replaces the entry and closes all of its
 * connections.
 */
export function connectionInvalidated(
  previous: EgressPolicy,
  next: EgressPolicy,
  hostname: string
) {
  return (
    !permitted(next, hostname) ||
    previous.allocationRef !== next.allocationRef ||
    previous.audit !== next.audit ||
    (previous.allowlist === undefined) !== (next.allowlist === undefined) ||
    intercepted(previous, hostname) !== intercepted(next, hostname) ||
    secretHost(previous, hostname) !== secretHost(next, hostname)
  );
}
