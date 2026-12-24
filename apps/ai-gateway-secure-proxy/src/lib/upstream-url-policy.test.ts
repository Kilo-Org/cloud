import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { OutgoingHttpHeaders, RequestListener } from 'node:http';
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type Server as HttpsServer,
} from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CredentialAdmission from './credential-admission';
import { createSecureProxyHandler } from './secure-proxy';
import {
  UpstreamAddressUnverifiedError,
  createPinnedLookup,
  pinnedHttpsRequest,
  validateAndResolveUpstreamUrl,
  type HttpsRequestFactory,
  type ResolveHostAddresses,
  type UpstreamUrlViolation,
} from './upstream-url-policy';

vi.mock('./credential-admission', async importOriginal => ({
  ...(await importOriginal<typeof CredentialAdmission>()),
  createServiceTokenAdmission: () => async () => null,
}));

const PUBLIC_IPV4 = '104.18.2.115';
const PUBLIC_IPV6 = '2606:4700::6812:273';
const TLS_HOST = 'llm.example.test';

let certDir = '';
let tlsKey = '';
let tlsCert = '';

beforeAll(() => {
  certDir = mkdtempSync(join(tmpdir(), 'secure-proxy-tls-'));
  const keyPath = join(certDir, 'key.pem');
  const certPath = join(certDir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      `/CN=${TLS_HOST}`,
      '-addext',
      `subjectAltName=DNS:${TLS_HOST}`,
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-addext',
      'extendedKeyUsage=serverAuth',
    ],
    { stdio: 'ignore' }
  );
  tlsKey = readFileSync(keyPath, 'utf8');
  tlsCert = readFileSync(certPath, 'utf8');
});

afterAll(() => {
  if (certDir !== '') rmSync(certDir, { recursive: true, force: true });
});

async function startHttpsServer(
  listener: RequestListener
): Promise<{ server: HttpsServer; port: number; close: () => Promise<void> }> {
  const server = createHttpsServer({ key: tlsKey, cert: tlsCert }, listener);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    server,
    port,
    close: async () => {
      server.closeAllConnections();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    },
  };
}

describe('validateAndResolveUpstreamUrl', () => {
  it('accepts an HTTPS URL whose host resolves only to public IPv4 and IPv6 addresses', async () => {
    const resolve = vi.fn<ResolveHostAddresses>(async () => [PUBLIC_IPV4, PUBLIC_IPV6]);

    const decision = await validateAndResolveUpstreamUrl(
      'https://LLM.Example.COM./v1/chat/completions',
      { resolveHostAddresses: resolve }
    );

    expect(decision).toMatchObject({
      allowed: true,
      hostname: 'llm.example.com',
      addresses: [PUBLIC_IPV4, PUBLIC_IPV6],
    });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith('llm.example.com', expect.any(AbortSignal));
  });

  it.each<[string, UpstreamUrlViolation]>([
    ['not-a-url', 'invalid_url'],
    ['http://llm.example.com/v1', 'non_https'],
    ['ftp://llm.example.com/v1', 'non_https'],
    ['https://localhost/v1', 'non_public_host'],
    ['https://LOCALHOST./v1', 'non_public_host'],
    ['https://api.localhost/v1', 'non_public_host'],
    ['https://127.0.0.1/v1', 'non_public_host'],
    ['https://2130706433/v1', 'non_public_host'],
    ['https://0x7f.1/v1', 'non_public_host'],
    ['https://0.0.0.0/v1', 'non_public_host'],
    ['https://10.0.0.5/v1', 'non_public_host'],
    ['https://100.64.0.1/v1', 'non_public_host'],
    ['https://169.254.169.254/latest/meta-data', 'non_public_host'],
    ['https://172.16.0.1/v1', 'non_public_host'],
    ['https://192.168.1.1/v1', 'non_public_host'],
    ['https://[::1]/v1', 'non_public_host'],
    ['https://[::ffff:127.0.0.1]/v1', 'non_public_host'],
    ['https://[fc00::1]/v1', 'non_public_host'],
    ['https://[fd00:ec2::254]/v1', 'non_public_host'],
    ['https://[fe80::1]/v1', 'non_public_host'],
    ['https://[2002:7f00:1::]/v1', 'non_public_host'],
  ])('rejects %s as %s without invoking DNS', async (url, violation) => {
    const resolve = vi.fn<ResolveHostAddresses>(async () => [PUBLIC_IPV4]);

    await expect(
      validateAndResolveUpstreamUrl(url, { resolveHostAddresses: resolve })
    ).resolves.toEqual({ allowed: false, violation });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('accepts public IPv4 and IPv6 literal URLs without invoking DNS', async () => {
    const resolve = vi.fn<ResolveHostAddresses>(async () => []);

    await expect(
      validateAndResolveUpstreamUrl(`https://${PUBLIC_IPV4}/v1`, { resolveHostAddresses: resolve })
    ).resolves.toMatchObject({
      allowed: true,
      hostname: PUBLIC_IPV4,
      addresses: [PUBLIC_IPV4],
    });
    await expect(
      validateAndResolveUpstreamUrl(`https://[${PUBLIC_IPV6}]/v1`, {
        resolveHostAddresses: resolve,
      })
    ).resolves.toMatchObject({
      allowed: true,
      hostname: PUBLIC_IPV6,
      addresses: [PUBLIC_IPV6],
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('rejects a hostname when any resolved address is private or metadata', async () => {
    const resolve = vi.fn<ResolveHostAddresses>(async () => [PUBLIC_IPV4, '169.254.169.254']);

    await expect(
      validateAndResolveUpstreamUrl('https://dual.attacker.example/v1', {
        resolveHostAddresses: resolve,
      })
    ).resolves.toEqual({ allowed: false, violation: 'non_public_address' });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('retries a transient DNS error once and does not retry ENOTFOUND', async () => {
    const transient = vi
      .fn<ResolveHostAddresses>()
      .mockRejectedValueOnce(Object.assign(new Error('SERVFAIL'), { code: 'ESERVFAIL' }))
      .mockResolvedValueOnce([PUBLIC_IPV4]);

    await expect(
      validateAndResolveUpstreamUrl('https://flaky.example.com/v1', {
        resolveHostAddresses: transient,
      })
    ).resolves.toMatchObject({ allowed: true, addresses: [PUBLIC_IPV4] });
    expect(transient).toHaveBeenCalledTimes(2);

    const notFound = vi.fn<ResolveHostAddresses>(async () => {
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    });
    await expect(
      validateAndResolveUpstreamUrl('https://missing.example.com/v1', {
        resolveHostAddresses: notFound,
      })
    ).resolves.toEqual({ allowed: false, violation: 'dns_lookup_failed' });
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it('rejects with the abort reason when the signal aborts during DNS lookup', async () => {
    const controller = new AbortController();
    const abortReason = new Error('client disconnected');
    const resolve = vi.fn<ResolveHostAddresses>(() => Promise.withResolvers<string[]>().promise);

    const pending = validateAndResolveUpstreamUrl('https://slow.example.com/v1', {
      resolveHostAddresses: resolve,
      signal: controller.signal,
    });
    controller.abort(abortReason);

    await expect(pending).rejects.toBe(abortReason);
  });
});

describe('createPinnedLookup', () => {
  function runLookup(
    lookup: LookupFunction,
    hostname: string,
    options: Parameters<LookupFunction>[1]
  ) {
    const results: Array<[unknown, unknown, unknown]> = [];
    lookup(hostname, options, (error, address, family) => {
      results.push([error, address, family]);
    });
    return results;
  }

  it('returns pinned addresses for single and all lookups with case/dot normalization', () => {
    const lookup = createPinnedLookup('LLM.Example.Test.', [PUBLIC_IPV4, PUBLIC_IPV6]);

    expect(runLookup(lookup, 'llm.example.test', { all: false })).toEqual([[null, PUBLIC_IPV4, 4]]);
    expect(runLookup(lookup, 'LLM.EXAMPLE.TEST.', { all: true })).toEqual([
      [
        null,
        [
          { address: PUBLIC_IPV4, family: 4 },
          { address: PUBLIC_IPV6, family: 6 },
        ],
        undefined,
      ],
    ]);
    expect(runLookup(lookup, 'llm.example.test', { all: false, family: 6 })).toEqual([
      [null, PUBLIC_IPV6, 6],
    ]);
    expect(runLookup(lookup, 'llm.example.test', { all: false, family: 'IPv4' })).toEqual([
      [null, PUBLIC_IPV4, 4],
    ]);
  });

  it('refuses mismatched hostnames and unavailable address families', () => {
    const lookup = createPinnedLookup('llm.example.test', [PUBLIC_IPV4]);

    const [mismatchError] = runLookup(lookup, 'evil.example.test', { all: false })[0];
    expect(mismatchError).toBeInstanceOf(UpstreamAddressUnverifiedError);

    const [familyError] = runLookup(lookup, 'llm.example.test', { all: false, family: 6 })[0];
    expect(familyError).toBeInstanceOf(UpstreamAddressUnverifiedError);
  });

  it('rejects empty or non-public address lists upfront', () => {
    expect(() => createPinnedLookup('llm.example.test', [])).toThrow(
      UpstreamAddressUnverifiedError
    );
    expect(() => createPinnedLookup('llm.example.test', ['127.0.0.1'])).toThrow(
      UpstreamAddressUnverifiedError
    );
    expect(() => createPinnedLookup('llm.example.test', [PUBLIC_IPV4, '169.254.169.254'])).toThrow(
      UpstreamAddressUnverifiedError
    );
  });
});

describe('pinnedHttpsRequest end-to-end TLS wire behavior', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Captures the exact lookup and TLS options produced by `pinnedHttpsRequest`,
   * invokes the pinned lookup to assert it returns ONLY the expected public IP,
   * and routes the real TLS socket to the local test HTTPS server while keeping
   * real TLS SNI (`servername`) and X.509 hostname verification intact.
   */
  function loopbackTlsFactory(
    expectedPinnedIp: string,
    observed: {
      servername?: string;
      hostHeader?: string;
      lookupReturned?: unknown;
      agent?: unknown;
    }
  ): HttpsRequestFactory {
    return options => {
      observed.servername = options.servername;
      observed.agent = options.agent;
      const headerMap =
        options.headers && !Array.isArray(options.headers)
          ? (options.headers as OutgoingHttpHeaders)
          : undefined;
      observed.hostHeader = headerMap?.host !== undefined ? String(headerMap.host) : undefined;
      expect(typeof options.lookup).toBe('function');

      const pinnedLookup = options.lookup as LookupFunction;
      const redirectedLookup: LookupFunction = (hostname, lookupOptions, callback) => {
        pinnedLookup(hostname, lookupOptions, (error, address, family) => {
          if (error) {
            callback(error, '');
            return;
          }
          observed.lookupReturned = address;
          if (lookupOptions.all === true) {
            expect(address).toEqual([{ address: expectedPinnedIp, family: 4 }]);
            callback(null, [{ address: '127.0.0.1', family: 4 }]);
            return;
          }
          expect(address).toBe(expectedPinnedIp);
          expect(family).toBe(4);
          callback(null, '127.0.0.1', 4);
        });
      };

      return httpsRequest({
        ...options,
        ca: tlsCert,
        lookup: redirectedLookup,
      });
    };
  }

  it('resolves DNS once, dials the pinned IP with TLS SNI + Host header, and blocks rebinding', async () => {
    let serverSni: string | false | null | undefined;
    let serverHost: string | undefined;
    let serverPath: string | undefined;
    let serverAuth: string | undefined;
    let serverBody = '';

    const upstream = await startHttpsServer(async (req, res) => {
      serverSni = (req.socket as TLSSocket).servername;
      serverHost = req.headers.host;
      serverPath = req.url;
      serverAuth = req.headers.authorization;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      serverBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, {
        'content-type': 'application/json',
        'request-id': 'req-pinned-1',
        'x-internal-secret': 'do-not-forward',
      });
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      // Simulates a DNS-rebinding attacker: first answer is public, second is IMDS/loopback.
      const rebindingResolver = vi
        .fn<ResolveHostAddresses>()
        .mockResolvedValueOnce([PUBLIC_IPV4])
        .mockResolvedValueOnce(['169.254.169.254'])
        .mockResolvedValueOnce(['127.0.0.1']);

      const observed: {
        servername?: string;
        hostHeader?: string;
        lookupReturned?: unknown;
        agent?: unknown;
      } = {};
      const handler = createSecureProxyHandler({
        waitUntil: () => {},
        resolveHostAddresses: rebindingResolver,
        sendUpstreamRequest: req =>
          pinnedHttpsRequest(req, loopbackTlsFactory(PUBLIC_IPV4, observed)),
      });

      const response = await handler(
        new Request('https://secure-proxy.example.com/api/proxy', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'test-model',
            messages: [{ role: 'user', content: 'hello' }],
            kilo_secure_proxy: {
              url: `https://${TLS_HOST}:${upstream.port}/v1/chat/completions?api-version=1`,
              headers: {
                authorization: 'Bearer upstream-key',
                host: 'spoofed.attacker.example',
              },
            },
          }),
        })
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true });
      expect(response.headers.get('request-id')).toBe('req-pinned-1');
      expect(response.headers.get('x-internal-secret')).toBeNull();

      // DNS ran strictly once; rebinding answers were never requested or dialed.
      expect(rebindingResolver).toHaveBeenCalledTimes(1);
      expect(observed.lookupReturned).toBeDefined();
      expect(observed.agent).toBe(false);
      expect(observed.servername).toBe(TLS_HOST);
      expect(observed.hostHeader).toBe(`${TLS_HOST}:${upstream.port}`);
      expect(serverSni).toBe(TLS_HOST);
      expect(serverHost).toBe(`${TLS_HOST}:${upstream.port}`);
      expect(serverPath).toBe('/v1/chat/completions?api-version=1');
      expect(serverAuth).toBe('Bearer upstream-key');
      expect(JSON.parse(serverBody)).toEqual({
        model: 'test-model',
        messages: [{ role: 'user', content: 'hello' }],
      });
    } finally {
      await upstream.close();
    }
  });

  it('never follows upstream 3xx redirects over the real TLS wire', async () => {
    let redirectTargetHit = false;
    const redirectTarget = await startHttpsServer((_req, res) => {
      redirectTargetHit = true;
      res.writeHead(200).end('leaked');
    });
    const upstream = await startHttpsServer((_req, res) => {
      res.writeHead(307, {
        location: `https://${TLS_HOST}:${redirectTarget.port}/internal-secret`,
      });
      res.end();
    });

    try {
      const observed = {};
      const handler = createSecureProxyHandler({
        waitUntil: () => {},
        resolveHostAddresses: async () => [PUBLIC_IPV4],
        sendUpstreamRequest: req =>
          pinnedHttpsRequest(req, loopbackTlsFactory(PUBLIC_IPV4, observed)),
      });

      const response = await handler(
        new Request('https://secure-proxy.example.com/api/proxy', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kilo_secure_proxy: {
              url: `https://${TLS_HOST}:${upstream.port}/v1/chat/completions`,
              headers: { authorization: 'Bearer upstream-key' },
            },
          }),
        })
      );

      expect(response.status).toBe(502);
      expect(response.headers.get('location')).toBeNull();
      expect(redirectTargetHit).toBe(false);
    } finally {
      await upstream.close();
      await redirectTarget.close();
    }
  });

  it('relays streamed SSE and gzip-compressed responses cleanly over pinned HTTPS', async () => {
    const upstream = await startHttpsServer((req, res) => {
      if (req.url === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: chunk-1\n\n');
        res.end('data: chunk-2\n\n');
        return;
      }
      const compressed = gzipSync(Buffer.from(JSON.stringify({ decoded: true })));
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      });
      res.end(compressed);
    });

    try {
      const handler = createSecureProxyHandler({
        waitUntil: () => {},
        resolveHostAddresses: async () => [PUBLIC_IPV4],
        sendUpstreamRequest: req => pinnedHttpsRequest(req, loopbackTlsFactory(PUBLIC_IPV4, {})),
      });

      const sseResponse = await handler(
        new Request('https://secure-proxy.example.com/api/proxy', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kilo_secure_proxy: { url: `https://${TLS_HOST}:${upstream.port}/sse`, headers: {} },
          }),
        })
      );
      expect(sseResponse.status).toBe(200);
      expect(sseResponse.headers.get('content-type')).toBe('text/event-stream');
      expect(sseResponse.headers.get('content-encoding')).toBe('identity');
      await expect(sseResponse.text()).resolves.toBe('data: chunk-1\n\ndata: chunk-2\n\n');

      const gzipResponse = await handler(
        new Request('https://secure-proxy.example.com/api/proxy', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kilo_secure_proxy: { url: `https://${TLS_HOST}:${upstream.port}/gzip`, headers: {} },
          }),
        })
      );
      expect(gzipResponse.status).toBe(200);
      expect(gzipResponse.headers.get('content-encoding')).toBe('identity');
      await expect(gzipResponse.json()).resolves.toEqual({ decoded: true });
    } finally {
      await upstream.close();
    }
  });

  it('fails closed if pinnedHttpsRequest is called directly with a non-public IP or HTTP URL', async () => {
    const factory = vi.fn<HttpsRequestFactory>();
    const lookup = createPinnedLookup(TLS_HOST, [PUBLIC_IPV4]);

    await expect(
      pinnedHttpsRequest(
        {
          url: new URL(`https://${TLS_HOST}/v1`),
          hostname: TLS_HOST,
          addresses: ['127.0.0.1'],
          lookup,
          method: 'POST',
          headers: new Headers(),
          body: '{}',
          signal: new AbortController().signal,
        },
        factory
      )
    ).rejects.toThrow(TypeError);

    await expect(
      pinnedHttpsRequest(
        {
          url: new URL(`http://${TLS_HOST}/v1`),
          hostname: TLS_HOST,
          addresses: [PUBLIC_IPV4],
          lookup,
          method: 'POST',
          headers: new Headers(),
          body: '{}',
          signal: new AbortController().signal,
        },
        factory
      )
    ).rejects.toThrow(TypeError);

    expect(factory).not.toHaveBeenCalled();
  });
});
