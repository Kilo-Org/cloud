import { X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { Readable } from 'node:stream';
import { checkServerIdentity } from 'node:tls';
import { createClient, sandboxScopes, type Client, type ClientOptions } from './index.js';

const serviceName = 'cloud-agent-next-sandbox-v1.development.kilo.invalid';

export type DevelopmentSandboxOptions = {
  port: number;
  certificate: string;
  organizationId: string;
  token: string | (() => string | Promise<string>);
};

export function createDevelopmentSandboxClient({
  port,
  certificate,
  organizationId,
  token,
}: DevelopmentSandboxOptions): Client {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !organizationId.trim()) {
    throw new Error('A local Sandbox v1 port and an organization ID are required.');
  }
  const pin = new X509Certificate(certificate);
  if (pin.checkHost(serviceName, { wildcards: false, subject: 'never' }) === undefined) {
    throw new Error('Expected the Cloud Agent Next Sandbox v1 development certificate.');
  }
  const origin = new URL(`https://127.0.0.1:${port}`).origin;
  const devFetch: NonNullable<ClientOptions['fetch']> = async (input, init) => {
    if (!(input instanceof URL) || input.origin !== origin || !input.pathname.startsWith('/v1/')) {
      throw new Error('Not the configured Sandbox v1 development endpoint.');
    }
    const headers = new Headers(init?.headers);
    headers.set('accept-encoding', 'identity');
    const body = init?.body;
    let payload: string | Uint8Array | undefined;
    if (typeof body === 'string' || body instanceof Uint8Array) payload = body;
    else if (body instanceof ArrayBuffer) payload = new Uint8Array(body);
    else if (body instanceof Blob) payload = new Uint8Array(await body.arrayBuffer());
    else if (body != null) throw new Error('Unsupported Sandbox v1 request body.');

    return new Promise<Response>((resolve, reject) => {
      const req = request(
        input,
        {
          agent: false,
          method: init?.method,
          headers: Object.fromEntries(headers),
          signal: init?.signal ?? undefined,
          ca: pin.toString(),
          servername: serviceName,
          rejectUnauthorized: true,
          checkServerIdentity: (_name, peer) =>
            checkServerIdentity(serviceName, peer) ??
            (pin.raw.equals(peer.raw) ? undefined : new Error('Sandbox v1 certificate changed.')),
        },
        res => {
          const status = res.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            res.destroy();
            resolve(new Response(null, { status }));
            return;
          }
          try {
            const headers = new Headers();
            for (const [name, values] of Object.entries(res.headersDistinct)) {
              for (const value of values ?? []) headers.append(name, value);
            }
            const noBody = status === 204 || status === 205;
            if (noBody) res.resume();
            const body = noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
            resolve(new Response(body, { status, headers }));
          } catch (error) {
            res.destroy();
            reject(error);
          }
        }
      );
      req.on('error', reject);
      req.end(payload);
    });
  };

  return createClient({
    token,
    organizationId,
    scope: sandboxScopes.use,
    url: origin,
    fetch: devFetch,
    webSocket: () => {
      throw new Error('Sandbox v1 development transport does not support WebSockets.');
    },
  });
}
