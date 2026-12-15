import { createServer, type Socket } from 'node:net';
import { buildEgressAuditRequest } from '@kilocode/worker-utils/egress-audit';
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
import { acceptAuthorizedTls, acceptScmTls } from './scm-intercept.js';
import { readTlsClientHello } from './tls-client-hello.js';
import { openTransparentTunnel } from './tunnel.js';
import {
  intercepted,
  permitted,
  secretHost,
  type EgressLease,
  type EgressLeases,
  type EgressPolicy,
} from './egress-lease.js';
import { openWebSocketAtAddress } from './websocket-at-address.js';
import { createSourceConnectionLimiter, defaultPerSourceLimit } from './source-limit.js';

type PublicTlsConnection = {
  client: Socket;
  hostname: string;
  head: Buffer;
  address: string;
  lease: EgressLease;
  signal: AbortSignal;
};

/** The lease source selects each connection's policy. The network admits only sandbox clients. */
type TransparentTlsOptions = {
  leases: EgressLeases;
  resolve: PublicResolver;
  certificate(hostname: string): Promise<HostTlsMaterial>;
  send?: HttpsRequestFactory;
  /** The total for the listener. The lease source bounds each allocation's share. */
  maxConnections?: number;
  /** Per-source TCP cap enforced on acceptance, before the ClientHello is read. */
  maxConnectionsPerSource?: number;
};

export function createTransparentTlsServer(input: TransparentTlsOptions) {
  const maxConnections = input.maxConnections ?? 64;
  const sourceLimiter = createSourceConnectionLimiter(
    input.maxConnectionsPerSource ?? defaultPerSourceLimit(maxConnections, 32)
  );
  const clients = new Set<Socket>();
  const server = createServer({ pauseOnConnect: true }, client => {
    if (!sourceLimiter.admit(client)) return;
    if (clients.size >= maxConnections) {
      client.destroy();
      return;
    }
    clients.add(client);
    const controller = new AbortController();
    const { signal } = controller;
    let lease: EgressLease | undefined;
    client.setTimeout(15_000, () => client.destroy());
    client.on('error', () => client.destroy());
    client.on('close', () => {
      controller.abort();
      lease?.release();
      clients.delete(client);
    });
    void (async () => {
      const { hostname, head } = await readTlsClientHello(
        client,
        AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      );
      lease = await input.leases.acquire(
        client.remoteAddress,
        hostname,
        () => client.destroy(),
        signal
      );
      const decision = await admitConnect({
        hostname,
        policy: lease.policy(),
        resolve: input.resolve,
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
      const connection = { client, head, hostname, lease, signal };
      if (decision.kind === 'intercept') {
        const tls = await input.certificate(hostname);
        if (!client.destroyed) acceptScmTls({ ...connection, tls });
        return;
      }
      if (terminated(current, hostname)) {
        const tls = await input.certificate(hostname);
        if (!client.destroyed)
          acceptRestrictedTls({ ...connection, address: decision.address }, input.send, tls);
        return;
      }
      openTransparentTunnel({ ...connection, address: decision.address });
    })().catch(() => client.destroy());
  });
  server.maxConnections = maxConnections;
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
  const { lease, signal } = connection;
  acceptAuthorizedTls(
    { ...connection, tls },
    {
      authorized: policy => terminated(policy, connection.hostname),
      forward: async request => {
        const routing = await substituteNetworkSecrets(request, {
          // The Worker owns which aliases exist; the proxy only rejects malformed ones early.
          classify: alias => (isNetworkSecretAlias(alias) ? 'runtime' : null),
          resolve: alias => lease.resolveSecret(alias, request, signal),
        });
        if (routing.type === 'denied') {
          await request.body?.cancel();
          return routing.response;
        }
        return fetchAtAddress(
          routing.type === 'rewritten' ? routing.request : request,
          connection.address,
          send
        );
      },
      upgrade: (request, target, socket, head) => {
        // A WebSocket handshake cannot carry a secret: its frames are not inspected after it.
        if (networkSecretAliases(request.rawHeaders.join(' ') + ' ' + target.href).length > 0) {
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
        });
      },
    }
  );
}
