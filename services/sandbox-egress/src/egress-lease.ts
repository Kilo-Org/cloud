import type {
  AwsStackProxyEgressCount,
  AwsStackProxyGrant,
} from '@kilocode/worker-utils/aws-stack-proxy';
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

type HostPolicy = {
  allowlist?: readonly string[];
  interceptedHosts?: readonly string[];
  networkSecretHosts?: readonly string[];
};

const compiledHosts: unique symbol = Symbol('compiledEgressHosts');
type CompiledHostSets = {
  allowlist?: ReadonlySet<string>;
  interceptedHosts?: ReadonlySet<string>;
  networkSecretHosts?: ReadonlySet<string>;
};
type WithCompiledHosts = { [compiledHosts]?: CompiledHostSets };

/**
 * Canonical hostnames are the exact output of `egressDomainSchema`: lowercase ASCII DNS labels
 * with a letter in the final label, no trailing dot, and no IP address or URL syntax.
 */
const CANONICAL_HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isCanonicalHostname(hostname: string) {
  return CANONICAL_HOSTNAME.test(hostname);
}

function compiledHostSet(policy: object, key: keyof CompiledHostSets) {
  return (policy as WithCompiledHosts)[compiledHosts]?.[key];
}

/**
 * Compiles a policy's immutable host arrays into Sets for O(1) admission checks. The non-enumerable
 * Symbol keeps spread overrides, JSON output, and key iteration free of derived state.
 */
export function compileEgressPolicy<T extends HostPolicy>(policy: T): T {
  const compiled: CompiledHostSets = {};
  if (policy.allowlist !== undefined) compiled.allowlist = new Set(policy.allowlist);
  if (policy.interceptedHosts !== undefined)
    compiled.interceptedHosts = new Set(policy.interceptedHosts);
  if (policy.networkSecretHosts !== undefined)
    compiled.networkSecretHosts = new Set(policy.networkSecretHosts);
  Object.defineProperty(policy, compiledHosts, {
    value: compiled,
    enumerable: false,
    configurable: true,
  });
  return policy;
}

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
  if (!isCanonicalHostname(hostname)) return false;
  if (policy.allowlist === undefined) return true;
  const compiled = compiledHostSet(policy, 'allowlist');
  return compiled ? compiled.has(hostname) : policy.allowlist.includes(hostname);
}

export function intercepted(policy: Pick<EgressPolicy, 'interceptedHosts'>, hostname: string) {
  if (!isCanonicalHostname(hostname)) return false;
  const compiled = compiledHostSet(policy, 'interceptedHosts');
  return compiled ? compiled.has(hostname) : policy.interceptedHosts.includes(hostname);
}

/** A network secret host is TLS-terminated so its placeholders can be replaced. */
export function secretHost(policy: Pick<EgressPolicy, 'networkSecretHosts'>, hostname: string) {
  if (!isCanonicalHostname(hostname)) return false;
  if (policy.networkSecretHosts === undefined) return false;
  const compiled = compiledHostSet(policy, 'networkSecretHosts');
  return compiled ? compiled.has(hostname) : policy.networkSecretHosts.includes(hostname);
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
  if (
    previous.allocationRef !== next.allocationRef ||
    previous.audit !== next.audit ||
    (previous.allowlist === undefined) !== (next.allowlist === undefined)
  )
    return true;
  return (
    !permitted(next, hostname) ||
    intercepted(previous, hostname) !== intercepted(next, hostname) ||
    secretHost(previous, hostname) !== secretHost(next, hostname)
  );
}
