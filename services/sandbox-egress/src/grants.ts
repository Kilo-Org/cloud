import { isIPv4 } from 'node:net';
import {
  AWS_STACK_PROXY_MAX_GRANTS,
  type AwsStackProxyGrant,
} from '@kilocode/worker-utils/aws-stack-proxy';
import type { EgressAuditRequest } from '@kilocode/worker-utils/egress-audit';
import {
  compileEgressPolicy,
  connectionInvalidated,
  EgressLeaseError,
  type EgressLease,
  type EgressLeases,
} from './egress-lease.js';

type Connection = { hostname: string; close: () => void };
type Entry = { grant: AwsStackProxyGrant; connections: Set<Connection> };

/** A dual-stack listener reports an IPv4 client as IPv4-mapped IPv6. Other sources get no grant. */
export function sourceAddress(remote: string | undefined): string | undefined {
  if (!remote) return undefined;
  const address = remote.startsWith('::ffff:') ? remote.slice('::ffff:'.length) : remote;
  return isIPv4(address) ? address : undefined;
}

export type GrantAuthority = {
  audit(grant: AwsStackProxyGrant, row: EgressAuditRequest, signal: AbortSignal): Promise<void>;
  forwardScm(grant: AwsStackProxyGrant, request: Request, signal: AbortSignal): Promise<Response>;
  resolveSecret(
    grant: AwsStackProxyGrant,
    alias: string,
    request: Request,
    signal: AbortSignal
  ): Promise<unknown>;
};

function sameAllocation(a: AwsStackProxyGrant, b: AwsStackProxyGrant) {
  return (
    a.allocationId === b.allocationId &&
    a.instanceId === b.instanceId &&
    a.sandboxId === b.sandboxId
  );
}

/**
 * The stack proxy's replica of the Worker's grants, keyed by sandbox source address. The Worker
 * owns the map and sends changes in order on one link, so the registry applies them as they come.
 * Every grant drops when the link stops renewing them, and each affected connection closes.
 */
export function createGrantRegistry(
  input: GrantAuthority & {
    now?: () => number;
    maxConnectionsPerAllocation?: number;
    onExpired?: () => void;
  }
) {
  const entries = new Map<string, Entry>();
  const now = input.now ?? Date.now;
  const maxConnections = input.maxConnectionsPerAllocation ?? 32;
  let valid = false;
  let freshUntil = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  function drop(address: string, entry: Entry) {
    if (entries.get(address) !== entry) return;
    entries.delete(address);
    for (const connection of [...entry.connections]) connection.close();
  }
  function dropAll() {
    for (const [address, entry] of [...entries]) drop(address, entry);
  }
  function put(grant: AwsStackProxyGrant) {
    const entry = entries.get(grant.address);
    if (entry && sameAllocation(entry.grant, grant)) {
      const previous = entry.grant;
      const compiled = compileEgressPolicy(grant);
      entry.grant = compiled;
      for (const connection of [...entry.connections])
        if (connectionInvalidated(previous, compiled, connection.hostname)) connection.close();
      return;
    }
    // A new allocation on a reused address never inherits the previous instance's connections.
    if (entry) drop(grant.address, entry);
    if (entries.size >= AWS_STACK_PROXY_MAX_GRANTS) throw new Error('Too many stack proxy grants');
    entries.set(grant.address, { grant: compileEgressPolicy(grant), connections: new Set() });
  }
  function expire() {
    clearTimeout(expiry);
    expiry = undefined;
    const wasValid = valid;
    valid = false;
    freshUntil = 0;
    dropAll();
    if (wasValid) input.onExpired?.();
  }
  function extend(freshForMs: number, sentAt?: number) {
    const receivedAt = now();
    const anchoredAt = sentAt === undefined ? receivedAt : Math.min(sentAt, receivedAt);
    const deadline = anchoredAt + freshForMs;
    const remainingMs = deadline - receivedAt;
    if (remainingMs <= 0) return false;
    clearTimeout(expiry);
    freshUntil = deadline;
    expiry = setTimeout(expire, remainingMs);
    return true;
  }
  function renew(freshForMs: number, sentAt?: number) {
    if (!valid || freshUntil <= now()) {
      if (valid || expiry !== undefined) expire();
      return false;
    }
    if (!extend(freshForMs, sentAt)) {
      expire();
      return false;
    }
    return true;
  }
  function fresh() {
    return valid && freshUntil > now();
  }

  return {
    /**
     * The first message on each link. It replaces every grant, or changes nothing if invalid.
     * A snapshot whose anchored freshness already elapsed fails closed without activating grants.
     */
    replace(grants: readonly AwsStackProxyGrant[], freshForMs: number, sentAt?: number) {
      const addresses = new Set(grants.map(grant => grant.address));
      if (addresses.size !== grants.length || grants.length > AWS_STACK_PROXY_MAX_GRANTS)
        throw new Error('Invalid stack proxy grant snapshot');
      if (!extend(freshForMs, sentAt)) {
        expire();
        return false;
      }
      for (const [address, entry] of [...entries])
        if (!addresses.has(address)) drop(address, entry);
      for (const grant of grants) put(grant);
      valid = true;
      return true;
    },
    put,
    /** Removes the grant only while it still belongs to the named allocation. */
    revoke(address: string, allocationId: string) {
      const entry = entries.get(address);
      if (entry?.grant.allocationId === allocationId) drop(address, entry);
    },
    renew,
    /** Whether the registry still holds an unexpired snapshot. */
    fresh,
    /** The current grant of a client address, for the sandbox VM endpoints. */
    lookup(source: string | undefined): AwsStackProxyGrant | undefined {
      const address = sourceAddress(source);
      return address && fresh() ? entries.get(address)?.grant : undefined;
    },
    async acquire(
      source: string | undefined,
      hostname: string,
      close: () => void,
      signal: AbortSignal
    ): Promise<EgressLease> {
      signal.throwIfAborted();
      const address = sourceAddress(source);
      const found = address ? entries.get(address) : undefined;
      if (!address || !found || !fresh()) throw new EgressLeaseError('grant_unavailable');
      if (found.connections.size >= maxConnections)
        throw new EgressLeaseError('grant_connection_limit');
      const entry = found;
      const connection = { hostname, close };
      entry.connections.add(connection);
      let released = false;
      function current() {
        if (released || entries.get(entry.grant.address) !== entry || !fresh())
          throw new EgressLeaseError('grant_unavailable');
        return entry.grant;
      }
      return {
        policy: current,
        // The link pushes every change in order, so the current grant is already the newest one.
        refresh: async () => current(),
        audit: async (row, auditSignal) => {
          const grant = current();
          try {
            return await input.audit(grant, row, auditSignal);
          } catch {
            throw new EgressLeaseError('audit_failed');
          }
        },
        forwardScm: async (request, scmSignal) => input.forwardScm(current(), request, scmSignal),
        resolveSecret: async (alias, request, secretSignal) =>
          input.resolveSecret(current(), alias, request, secretSignal),
        release() {
          if (released) return;
          released = true;
          entry.connections.delete(connection);
        },
      };
    },
    close() {
      clearTimeout(expiry);
      expiry = undefined;
      valid = false;
      freshUntil = 0;
      dropAll();
    },
  };
}

export type GrantRegistry = ReturnType<typeof createGrantRegistry> & EgressLeases;
