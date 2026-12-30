import { createServer as createHttpServer, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { createServer as createTlsServer } from 'node:tls';
import {
  EGRESS_TLS_13_COMPAT_CIPHERS,
  EGRESS_TLS_COMPAT_CURVES,
  EGRESS_TLS_STRICT_CIPHERS,
  EGRESS_TLS_STRICT_CURVES,
} from '../../../packages/worker-utils/src/egress-tls.js';
import {
  closeAfterResponseWithUnreadBody,
  incomingRequest,
  sendHttpResponse,
} from './http-message.js';
import {
  recordDohFailure,
  recordLeaseFailure,
  recordUpstreamFailure,
  type EgressDiagnostics,
} from './egress-diagnostics.js';
import { intercepted, permitted, type EgressLease, type EgressPolicy } from './egress-lease.js';
import type { HostTlsMaterial } from './host-certificates.js';

type AuthorizedTls = {
  client: Socket;
  head: Buffer;
  hostname: string;
  lease: EgressLease;
  signal: AbortSignal;
  tls: HostTlsMaterial;
  diagnostics?: EgressDiagnostics;
};

export function acceptScmTls(input: AuthorizedTls) {
  acceptAuthorizedTls(input, {
    authorized: policy => intercepted(policy, input.hostname),
    forward: request => input.lease.forwardScm(request, input.signal),
  });
}

export function acceptAuthorizedTls(
  input: AuthorizedTls,
  transport: {
    authorized(policy: EgressPolicy): boolean;
    forward(request: Request, policy: EgressPolicy): Promise<Response>;
    upgrade?(
      this: void,
      request: IncomingMessage,
      target: URL,
      policy: EgressPolicy,
      socket: Duplex,
      head: Buffer
    ): void | Promise<void>;
    /** Keep strict CNSA-only curves/cipher for Kilo SCM git; allow standard TLS 1.3 fallbacks for customer sandbox tools. */
    strictTls?: boolean;
  }
) {
  const { client, head, hostname, lease, signal, diagnostics } = input;
  client.setTimeout(120_000);
  let busy = false;
  const recordForwardFailure = (error: unknown) => {
    if (!diagnostics) return;
    recordUpstreamFailure(error, signal, diagnostics, hostname, 'https');
    recordDohFailure(error, signal, diagnostics, hostname, 'https');
  };
  async function admit(request: IncomingMessage) {
    const host = request.headers.host?.toLowerCase();
    if (
      busy ||
      (host !== hostname && host !== `${hostname}:443`) ||
      !request.url?.startsWith('/') ||
      request.url.startsWith('//') ||
      /[\\#]/.test(request.url) ||
      request.rawHeaders.filter(
        (_, i) =>
          i % 2 === 0 &&
          ['host', 'authorization', 'private-token'].includes(request.rawHeaders[i].toLowerCase())
      ).length >
        [host, request.headers.authorization, request.headers['private-token']].filter(
          value => value !== undefined
        ).length
    )
      return null;
    busy = true;
    let policy: EgressPolicy;
    try {
      policy = await lease.refresh();
    } catch (error) {
      if (diagnostics) recordLeaseFailure(error, signal, diagnostics, hostname, 'https');
      throw error;
    }
    if (!transport.authorized(policy) || !permitted(policy, hostname) || client.destroyed)
      return null;
    const target = new URL(request.url, `https://${hostname}`);
    if (target.hostname !== hostname) return null;
    try {
      lease.policy();
    } catch (error) {
      if (diagnostics) recordLeaseFailure(error, signal, diagnostics, hostname, 'https');
      throw error;
    }
    return { target, policy };
  }
  const inner = createHttpServer(
    { maxHeaderSize: 32_768, insecureHTTPParser: false },
    (request, response) => {
      const hasBody =
        request.headers['transfer-encoding'] !== undefined ||
        Number(request.headers['content-length']) > 0;
      void (async () => {
        const admitted = await admit(request);
        if (!admitted) {
          response.writeHead(403, { Connection: 'close' }).end();
          client.destroy();
          return;
        }
        const outbound = incomingRequest(request, admitted.target, signal);
        if (!outbound) {
          response.writeHead(400, { Connection: 'close' }).end();
          return;
        }
        const upstream = await transport.forward(outbound, admitted.policy);
        if (upstream.status >= 400 && outbound.body !== null && !request.readableEnded) {
          closeAfterResponseWithUnreadBody(request, response);
        }
        sendHttpResponse(upstream, response, signal);
      })().catch(error => {
        recordForwardFailure(error);
        if (!response.headersSent) {
          if (hasBody && !request.readableEnded) {
            closeAfterResponseWithUnreadBody(request, response);
          }
          response.writeHead(503, { Connection: 'close' }).end();
        } else {
          response.destroy();
        }
      });
      response.once('finish', () => {
        busy = false;
      });
    }
  );
  inner.maxHeadersCount = 64;
  inner.headersTimeout = 15_000;
  inner.requestTimeout = 120_000;
  inner.keepAliveTimeout = 5_000;
  inner.on('clientError', (_error, socket) => socket.destroy());
  inner.on('connect', (_request, socket) => socket.destroy());
  inner.on('upgrade', (request, socket, firstBytes) => {
    if (!transport.upgrade) {
      socket.destroy();
      return;
    }
    socket.pause();
    const upgrade = transport.upgrade;
    void admit(request)
      .then(async admitted => {
        if (!admitted) socket.destroy();
        else await upgrade(request, admitted.target, admitted.policy, socket, firstBytes);
      })
      .catch(() => socket.destroy());
  });
  const strictTls = transport.strictTls ?? true;
  const tls = createTlsServer(
    {
      key: input.tls.privateKey,
      cert: input.tls.certificate,
      minVersion: 'TLSv1.3',
      ecdhCurve: strictTls ? EGRESS_TLS_STRICT_CURVES : EGRESS_TLS_COMPAT_CURVES,
      ciphers: strictTls ? EGRESS_TLS_STRICT_CIPHERS : EGRESS_TLS_13_COMPAT_CIPHERS,
      ALPNProtocols: ['http/1.1'],
      handshakeTimeout: 10_000,
    },
    secure => {
      if (
        typeof secure.servername !== 'string' ||
        secure.servername.toLowerCase().replace(/\.$/, '') !== hostname ||
        signal.aborted
      ) {
        secure.destroy();
        return;
      }
      secure.on('error', () => client.destroy());
      inner.emit('connection', secure);
    }
  );
  tls.on('tlsClientError', () => client.destroy());
  // TLS reads the buffered ClientHello when it takes ownership of the raw socket.
  if (head.length) client.unshift(head);
  tls.emit('connection', client);
}
