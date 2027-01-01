import { createServer, type IncomingMessage } from 'node:http';
import { egressDomainSchema } from '@kilocode/worker-utils/egress-allowlist';
import { buildEgressAuditRequest } from '@kilocode/worker-utils/egress-audit';
import { admitConnect } from './connect-admission.js';
import {
  noopEgressDiagnostics,
  recordLeaseFailure,
  recordUpstreamFailure,
  withDnsDiagnostics,
  type EgressDiagnostics,
} from './egress-diagnostics.js';
import { intercepted, permitted, type EgressLease, type EgressLeases } from './egress-lease.js';
import { sourceAddress } from './grants.js';
import {
  closeAfterResponseWithUnreadBody,
  incomingRequest,
  sendHttpResponse,
} from './http-message.js';
import { fetchHttpAtAddress, type PublicResolver } from './https-transport.js';

function originTarget(request: IncomingMessage) {
  const authority = /^([A-Za-z0-9.-]+)(?::80)?$/.exec(request.headers.host ?? '');
  if (
    !authority ||
    request.rawHeaders.filter((name, index) => index % 2 === 0 && name.toLowerCase() === 'host')
      .length !== 1 ||
    !request.url?.startsWith('/') ||
    request.url.startsWith('//') ||
    /[\\#]/.test(request.url) ||
    request.url.length > 16_384
  )
    return undefined;
  const hostname = egressDomainSchema.safeParse(authority[1]).data;
  return hostname ? new URL(request.url, `http://${hostname}`) : undefined;
}

/** Plain HTTP egress. The lease source selects the policy; managed SCM requires HTTPS. */
export function createTransparentHttpServer(input: {
  leases: EgressLeases;
  resolve: PublicResolver;
  forward?: typeof fetchHttpAtAddress;
  diagnostics?: EgressDiagnostics;
  /** The total for the listener. The lease source bounds each allocation's share. */
  maxConnections?: number;
  /**
   * Per-source cap on accepted sockets, enforced on 'connection' before headers
   * are parsed so idle/slow-header sockets cannot exhaust the shared listener.
   * Defaults to `Math.min(16, Math.max(1, Math.floor(maxConnections / 2)))`,
   * clamped to `maxConnections`.
   */
  maxConnectionsPerSource?: number;
}) {
  const maxConnections = input.maxConnections ?? 64;
  const diagnostics = input.diagnostics ?? noopEgressDiagnostics;
  const resolve = withDnsDiagnostics(input.resolve, diagnostics, 'http');
  const maxConnectionsPerSource = Math.min(
    maxConnections,
    Math.max(
      1,
      input.maxConnectionsPerSource ?? Math.min(16, Math.max(1, Math.floor(maxConnections / 2)))
    )
  );
  const server = createServer({ maxHeaderSize: 16_384 }, (request, response) => {
    response.shouldKeepAlive = false;
    const close = (code: number) => response.writeHead(code, { Connection: 'close' }).end();
    const url = originTarget(request);
    if (!url) {
      close(400);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const outbound = incomingRequest(request, url, signal);
    if (!outbound) {
      close(400);
      return;
    }
    let lease: EgressLease | undefined;
    response.once('close', () => {
      controller.abort();
      lease?.release();
    });
    void (async () => {
      lease = await input.leases.acquire(
        request.socket.remoteAddress,
        url.hostname,
        () => response.destroy(),
        signal
      );
      const decision = await admitConnect({
        hostname: url.hostname,
        policy: lease.policy(),
        resolve,
        signal,
      });
      const policy = lease.policy();
      const allowed = decision.kind === 'tunnel';
      if (policy.audit)
        await lease.audit(
          buildEgressAuditRequest({
            requestId: crypto.randomUUID(),
            allocationRef: policy.allocationRef,
            timestamp: new Date().toISOString(),
            method: request.method ?? 'GET',
            url,
            decision: allowed ? 'allowed' : 'denied',
          }),
          signal
        );
      const current = lease.policy();
      if (signal.aborted) return;
      if (!allowed || !permitted(current, url.hostname) || intercepted(current, url.hostname)) {
        if (outbound.body !== null && !request.readableEnded) {
          closeAfterResponseWithUnreadBody(request, response);
        }
        close(403);
        return;
      }
      let upstream: Response;
      try {
        upstream = await (input.forward ?? fetchHttpAtAddress)(outbound, decision.address);
      } catch (error) {
        if (!response.destroyed)
          recordUpstreamFailure(error, signal, diagnostics, url.hostname, 'http');
        throw error;
      }
      if (upstream.status >= 400 && outbound.body !== null && !request.readableEnded) {
        closeAfterResponseWithUnreadBody(request, response);
      }
      sendHttpResponse(upstream, response, signal);
    })().catch(error => {
      recordLeaseFailure(error, signal, diagnostics, url.hostname, 'http');
      if (!response.headersSent && !response.destroyed) {
        if (outbound.body !== null && !request.readableEnded) {
          closeAfterResponseWithUnreadBody(request, response);
        }
        close(503);
      } else {
        response.destroy();
      }
    });
  });
  server.maxConnections = maxConnections;
  diagnostics.registerListener('http', server.maxConnections);
  const perSource = new Map<string, number>();
  let activeSockets = 0;
  server.on('connection', socket => {
    const source = sourceAddress(socket.remoteAddress);
    if (!source) {
      socket.destroy();
      return;
    }
    const active = perSource.get(source) ?? 0;
    if (active >= maxConnectionsPerSource || activeSockets >= maxConnections) {
      diagnostics.record('listener_max_connections', undefined, 'http');
      socket.destroy();
      return;
    }
    perSource.set(source, active + 1);
    activeSockets += 1;
    diagnostics.connectionOpened('http');
    let released = false;
    socket.once('close', () => {
      if (released) return;
      released = true;
      activeSockets -= 1;
      diagnostics.connectionClosed('http');
      const remaining = (perSource.get(source) ?? 1) - 1;
      if (remaining <= 0) perSource.delete(source);
      else perSource.set(source, remaining);
    });
  });
  server.maxRequestsPerSocket = 1;
  server.headersTimeout = 10_000;
  server.requestTimeout = 120_000;
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('connect', (_request, socket) => socket.destroy());
  server.on('upgrade', (_request, socket) => socket.destroy());
  server.on('drop', () => diagnostics.record('listener_max_connections', undefined, 'http'));
  return {
    server,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
