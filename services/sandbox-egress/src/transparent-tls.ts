import { createServer, type Socket } from 'node:net';
import {
  buildEgressAuditRequest,
  type EgressCredentialAudit,
} from '@kilocode/worker-utils/egress-audit';
import {
  isNetworkSecretAlias,
  networkSecretAliases,
  substituteNetworkSecrets,
} from '@kilocode/worker-utils/network-secret-substitution';
import type { HostTlsMaterial } from './host-certificates.js';
import {
  fetchAtAddress,
  type HttpsRequestFactory,
  type PublicResolver,
} from './https-transport.js';
import { admitConnect } from './connect-admission.js';
import {
  noopEgressDiagnostics,
  recordLeaseFailure,
  recordUpstreamConnectFailure,
  withDnsDiagnostics,
  type EgressDiagnostics,
} from './egress-diagnostics.js';
import { sourceAddress } from './grants.js';
import {
  intercepted,
  permitted,
  secretHost,
  type EgressLease,
  type EgressLeases,
  type EgressPolicy,
} from './egress-lease.js';
import { acceptAuthorizedTls, acceptScmTls } from './scm-intercept.js';
import { isIncomingMessageBody, markIncomingMessageBody } from './http-message.js';
import { readTlsClientHello } from './tls-client-hello.js';
import { openTransparentTunnel, type TunnelConnect } from './tunnel.js';
import { openWebSocketAtAddress } from './websocket-at-address.js';

type PublicTlsConnection = {
  client: Socket;
  hostname: string;
  head: Buffer;
  address: string;
  lease: EgressLease;
  signal: AbortSignal;
  diagnostics: EgressDiagnostics;
};

/** The lease source selects each connection's policy. The network admits only sandbox clients. */
type TransparentTlsOptions = {
  leases: EgressLeases;
  resolve: PublicResolver;
  certificate(hostname: string): Promise<HostTlsMaterial>;
  send?: HttpsRequestFactory;
  diagnostics?: EgressDiagnostics;
  clientHelloTimeoutMs?: number;
  tunnelConnect?: TunnelConnect;
  /** The total for the listener. The lease source bounds each allocation's share. */
  maxConnections?: number;
  /**
   * Per-source cap on accepted sockets, enforced on 'connection' before the
   * ClientHello is read so idle or stalled handshakes cannot exhaust the shared
   * listener. Defaults to `Math.min(32, Math.max(1, Math.floor(maxConnections / 2)))`,
   * clamped to `maxConnections`.
   */
  maxConnectionsPerSource?: number;
};

export function createTransparentTlsServer(input: TransparentTlsOptions) {
  // Allow 32 sandboxes to use their full 32-connection grants on this shared listener.
  const maxConnections = input.maxConnections ?? 1024;
  const diagnostics = input.diagnostics ?? noopEgressDiagnostics;
  const resolve = withDnsDiagnostics(input.resolve, diagnostics, 'https');
  const clientHelloTimeoutMs = input.clientHelloTimeoutMs ?? 10_000;
  const maxConnectionsPerSource = Math.min(
    maxConnections,
    Math.max(
      1,
      input.maxConnectionsPerSource ?? Math.min(32, Math.max(1, Math.floor(maxConnections / 2)))
    )
  );
  const clients = new Set<Socket>();
  const perSource = new Map<string, number>();
  const server = createServer({ pauseOnConnect: true }, client => {
    if (client.destroyed) return;
    const source = sourceAddress(client.remoteAddress);
    if (!source) {
      client.destroy();
      return;
    }
    const active = perSource.get(source) ?? 0;
    if (active >= maxConnectionsPerSource || clients.size >= maxConnections) {
      diagnostics.record('listener_max_connections', undefined, 'https');
      client.destroy();
      return;
    }
    perSource.set(source, active + 1);
    clients.add(client);
    diagnostics.connectionOpened('https');
    const controller = new AbortController();
    const { signal } = controller;
    let lease: EgressLease | undefined;
    let hostname: string | undefined;
    client.setTimeout(15_000, () => client.destroy());
    client.on('error', () => client.destroy());
    let released = false;
    client.once('close', () => {
      controller.abort();
      lease?.release();
      if (clients.delete(client)) diagnostics.connectionClosed('https');
      if (released) return;
      released = true;
      const remaining = (perSource.get(source) ?? 1) - 1;
      if (remaining <= 0) perSource.delete(source);
      else perSource.set(source, remaining);
    });
    void (async () => {
      const helloTimeout = AbortSignal.timeout(clientHelloTimeoutMs);
      let hello: Awaited<ReturnType<typeof readTlsClientHello>>;
      try {
        hello = await readTlsClientHello(client, AbortSignal.any([signal, helloTimeout]));
      } catch {
        if (helloTimeout.aborted && !signal.aborted)
          diagnostics.record('tls_client_hello_timeout', undefined, 'https');
        client.destroy();
        return;
      }
      hostname = hello.hostname;
      const { head } = hello;
      try {
        lease = await input.leases.acquire(
          client.remoteAddress,
          hostname,
          () => client.destroy(),
          signal
        );
      } catch (error) {
        recordLeaseFailure(error, signal, diagnostics, hostname, 'https');
        client.destroy();
        return;
      }
      const decision = await admitConnect({
        hostname,
        policy: lease.policy(),
        resolve,
        signal,
      });
      const policy = lease.policy();
      if (policy.audit) {
        await lease.audit(
          buildEgressAuditRequest({
            requestId: crypto.randomUUID(),
            allocationRef: policy.allocationRef,
            timestamp: new Date().toISOString(),
            method: 'CONNECT',
            scope: 'connection',
            url: new URL(`https://${hostname}/`),
            decision: decision.kind === 'refuse' ? 'denied' : 'allowed',
          }),
          signal
        );
      }
      const current = lease.policy();
      if (
        decision.kind === 'refuse' ||
        client.destroyed ||
        !permitted(current, hostname) ||
        intercepted(current, hostname) !== (decision.kind === 'intercept')
      ) {
        client.destroy();
        return;
      }
      const connection = { client, head, hostname, lease, signal, diagnostics };
      if (decision.kind === 'intercept') {
        const tls = await input.certificate(hostname);
        if (!client.destroyed) acceptScmTls({ ...connection, tls, diagnostics });
        return;
      }
      if (terminated(current, hostname)) {
        const tls = await input.certificate(hostname);
        if (!client.destroyed)
          acceptRestrictedTls(
            { ...connection, address: decision.address, diagnostics },
            input.send,
            tls
          );
        return;
      }
      openTransparentTunnel({
        ...connection,
        address: decision.address,
        connect: input.tunnelConnect,
        onFailure: reason => diagnostics.record(reason, hostname, 'https'),
      });
    })().catch(error => {
      recordLeaseFailure(error, signal, diagnostics, hostname, 'https');
      client.destroy();
    });
  });
  server.maxConnections = maxConnections;
  diagnostics.registerListener('https', server.maxConnections);
  server.on('drop', () => diagnostics.record('listener_max_connections', undefined, 'https'));
  return {
    server,
    close() {
      for (const client of clients) client.destroy();
      server.close();
    },
  };
}

/**
 * The proxy reads requests for an allowlist, so an allowlisted request can be checked, and for a
 * network secret host, so its placeholders can be replaced. Other public TLS is a byte tunnel.
 */
function terminated(policy: EgressPolicy, hostname: string) {
  return (
    !intercepted(policy, hostname) &&
    (policy.allowlist !== undefined || secretHost(policy, hostname))
  );
}

function acceptRestrictedTls(
  connection: PublicTlsConnection,
  send: HttpsRequestFactory | undefined,
  tls: HostTlsMaterial
) {
  const { lease, signal, diagnostics } = connection;
  async function auditRequest(
    policy: EgressPolicy,
    method: string,
    url: URL,
    decision: 'allowed' | 'denied',
    credentials: readonly EgressCredentialAudit[]
  ) {
    if (policy.audit) {
      try {
        await lease.audit(
          buildEgressAuditRequest({
            requestId: crypto.randomUUID(),
            allocationRef: policy.allocationRef,
            timestamp: new Date().toISOString(),
            method,
            url,
            decision,
            credentials,
          }),
          signal
        );
      } catch (error) {
        recordLeaseFailure(error, signal, diagnostics, connection.hostname, 'https');
        throw error;
      }
    }
    try {
      lease.policy();
    } catch (error) {
      recordLeaseFailure(error, signal, diagnostics, connection.hostname, 'https');
      throw error;
    }
  }
  acceptAuthorizedTls(
    { ...connection, tls },
    {
      strictTls: false,
      authorized: policy => terminated(policy, connection.hostname),
      forward: async (request, policy) => {
        const routing = await substituteNetworkSecrets(request, {
          // The Worker owns which aliases exist; the proxy only rejects malformed ones early.
          classify: alias => (isNetworkSecretAlias(alias) ? 'runtime' : null),
          resolve: alias => lease.resolveSecret(alias, request, signal),
        });
        const credentials = routing.type === 'unmanaged' ? [] : routing.audit;
        try {
          await auditRequest(
            policy,
            request.method,
            new URL(request.url),
            routing.type === 'denied' ? 'denied' : 'allowed',
            credentials
          );
        } catch (error) {
          if (routing.type === 'denied') await request.body?.cancel();
          throw error;
        }
        if (routing.type === 'denied') {
          await request.body?.cancel();
          return routing.response;
        }
        if (routing.type === 'rewritten' && isIncomingMessageBody(request.body)) {
          markIncomingMessageBody(routing.request.body);
        }
        return fetchAtAddress(
          routing.type === 'rewritten' ? routing.request : request,
          connection.address,
          send
        );
      },
      upgrade: async (request, target, policy, socket, head) => {
        // A WebSocket handshake cannot carry a secret: its frames are not inspected after it.
        const carriesSecret =
          networkSecretAliases(request.rawHeaders.join(' ') + ' ' + target.href).length > 0;
        try {
          await auditRequest(
            policy,
            request.method ?? 'GET',
            target,
            carriesSecret ? 'denied' : 'allowed',
            carriesSecret ? [{ credentialDecision: 'denied_location' }] : []
          );
        } catch {
          socket.destroy();
          return;
        }
        if (carriesSecret || signal.aborted || socket.destroyed) {
          socket.destroy();
          return;
        }
        openWebSocketAtAddress({
          request,
          target,
          socket,
          head,
          address: connection.address,
          signal: connection.signal,
          send,
          onUpstreamFailure: () =>
            recordUpstreamConnectFailure(
              connection.signal,
              diagnostics,
              connection.hostname,
              'https'
            ),
        });
      },
    }
  );
}
