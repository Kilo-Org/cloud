import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { ClientRequest, OutgoingHttpHeaders, RequestListener } from 'node:http';
import {
  Agent as HttpsAgent,
  createServer as createHttpsServer,
  request as httpsRequest,
  type Server as HttpsServer,
} from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CredentialAdmission from './credential-admission';
import { createSecureProxyHandler } from './secure-proxy';
import {
  UpstreamAddressUnverifiedError,
  clearUpstreamAgentPool,
  clearUpstreamDnsCache,
  createPinnedLookup,
  pinnedHttpsRequest,
  validateAndResolveUpstreamUrl,
  type HttpsRequestFactory,
  type PinnedUpstreamRequest,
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

async function closesWithin(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
    clearUpstreamAgentPool({ destroy: true });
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
      expect(observed.agent).toBeInstanceOf(HttpsAgent);
      expect((observed.agent as unknown as { keepAlive: boolean }).keepAlive).toBe(true);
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

  it('decodes stacked Content-Encoding codings in reverse order and strips upstream encoding headers', async () => {
    const payload = JSON.stringify({ stacked: true });
    const upstream = await startHttpsServer((req, res) => {
      if (req.url === '/gzip-br') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-encoding': 'gzip, br',
        });
        res.end(brotliCompressSync(gzipSync(Buffer.from(payload))));
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'br, identity, gzip',
      });
      res.end(gzipSync(brotliCompressSync(Buffer.from(payload))));
    });

    try {
      const gzipBr = await pinnedHttpsRequest(
        rawPinnedRequest(upstream.port, new AbortController().signal, '/gzip-br'),
        loopbackTlsFactory(PUBLIC_IPV4, {})
      );
      expect(gzipBr.headers.get('content-encoding')).toBeNull();
      expect(gzipBr.headers.get('content-length')).toBeNull();
      await expect(gzipBr.json()).resolves.toEqual({ stacked: true });

      const handler = createSecureProxyHandler({
        waitUntil: () => {},
        resolveHostAddresses: async () => [PUBLIC_IPV4],
        sendUpstreamRequest: req => pinnedHttpsRequest(req, loopbackTlsFactory(PUBLIC_IPV4, {})),
      });
      const response = await handler(
        new Request('https://secure-proxy.example.com/api/proxy', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kilo_secure_proxy: {
              url: `https://${TLS_HOST}:${upstream.port}/br-identity-gzip`,
              headers: {},
            },
          }),
        })
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-encoding')).toBe('identity');
      await expect(response.json()).resolves.toEqual({ stacked: true });
    } finally {
      await upstream.close();
    }
  });

  it('strips content-encoding and content-length when unwrapping a single coding', async () => {
    const upstream = await startHttpsServer((_req, res) => {
      const compressed = gzipSync(Buffer.from(JSON.stringify({ decoded: true })));
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(compressed.byteLength),
      });
      res.end(compressed);
    });

    try {
      const response = await pinnedHttpsRequest(
        rawPinnedRequest(upstream.port),
        loopbackTlsFactory(PUBLIC_IPV4, {})
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('content-length')).toBeNull();
      await expect(response.json()).resolves.toEqual({ decoded: true });
    } finally {
      await upstream.close();
    }
  });

  it.each(['compress', 'zstd', 'unknown-coding', 'gzip, unknown-coding'])(
    'rejects unsupported or mixed Content-Encoding %s before decoding',
    async coding => {
      const upstream = await startHttpsServer((_req, res) => {
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-encoding': coding,
        });
        res.end('raw-bytes');
      });

      try {
        await expect(
          pinnedHttpsRequest(rawPinnedRequest(upstream.port), loopbackTlsFactory(PUBLIC_IPV4, {}))
        ).rejects.toThrow(TypeError);

        const handler = createSecureProxyHandler({
          waitUntil: () => {},
          resolveHostAddresses: async () => [PUBLIC_IPV4],
          sendUpstreamRequest: req => pinnedHttpsRequest(req, loopbackTlsFactory(PUBLIC_IPV4, {})),
        });
        const response = await handler(
          new Request('https://secure-proxy.example.com/api/proxy', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              kilo_secure_proxy: { url: `https://${TLS_HOST}:${upstream.port}/v1`, headers: {} },
            }),
          })
        );
        expect(response.status).toBe(502);
        await expect(response.json()).resolves.toEqual({ error: 'Upstream request failed' });
      } finally {
        await upstream.close();
      }
    }
  );

  it('passes through a null-body status with an unsupported Content-Encoding header', async () => {
    const incoming = new EventEmitter() as EventEmitter & {
      rawHeaders: string[];
      statusCode: number;
      statusMessage: string;
      resume: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
    };
    incoming.rawHeaders = ['content-encoding', 'compress', 'x-test', 'value'];
    incoming.statusCode = 304;
    incoming.statusMessage = 'Not Modified';
    incoming.resume = vi.fn();
    incoming.destroy = vi.fn();

    const upstream = new EventEmitter() as EventEmitter & {
      end: (body: Buffer) => void;
      destroy: ReturnType<typeof vi.fn>;
    };
    upstream.end = () => {
      queueMicrotask(() => upstream.emit('response', incoming));
    };
    upstream.destroy = vi.fn();

    const factory: HttpsRequestFactory = () => upstream as unknown as ClientRequest;
    const response = await pinnedHttpsRequest(rawPinnedRequest(443), factory);

    expect(response.status).toBe(304);
    expect(response.body).toBeNull();
    expect(response.headers.get('content-encoding')).toBe('compress');
  });

  it('fails closed if pinnedHttpsRequest is called directly with a non-public IP or HTTP URL', async () => {
    const factory = vi.fn<HttpsRequestFactory>();

    await expect(
      pinnedHttpsRequest(
        {
          url: new URL(`https://${TLS_HOST}/v1`),
          hostname: TLS_HOST,
          addresses: ['127.0.0.1'],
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

  function rawPinnedRequest(
    port: number,
    signal: AbortSignal = new AbortController().signal,
    path = '/v1'
  ): PinnedUpstreamRequest {
    return {
      url: new URL(`https://${TLS_HOST}:${port}${path}`),
      hostname: TLS_HOST,
      addresses: [PUBLIC_IPV4],
      method: 'POST',
      headers: new Headers(),
      body: '{}',
      signal,
    };
  }

  it('tears down a malformed chunked HTTP 205 response without an unhandled error', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => {
      uncaught.push(error);
    };
    process.on('uncaughtException', onUncaught);
    const socketClosed = Promise.withResolvers<void>();
    const upstream = await startHttpsServer(req => {
      req.socket.once('close', () => socketClosed.resolve());
      req.socket.write(
        'HTTP/1.1 205 Reset Content\r\nTransfer-Encoding: chunked\r\n\r\nZZ\r\nnot-hex\r\n'
      );
    });

    try {
      const response = await pinnedHttpsRequest(
        rawPinnedRequest(upstream.port),
        loopbackTlsFactory(PUBLIC_IPV4, {})
      );
      expect(response.status).toBe(205);
      expect(response.body).toBeNull();
      await expect(closesWithin(socketClosed.promise, 1_000)).resolves.toBe(true);
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      await upstream.close();
    }
  });

  it('tears down a truncated HTTP 205 response when the client aborts', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => {
      uncaught.push(error);
    };
    process.on('uncaughtException', onUncaught);
    const socketClosed = Promise.withResolvers<void>();
    const upstream = await startHttpsServer(req => {
      req.socket.once('close', () => socketClosed.resolve());
      req.socket.write('HTTP/1.1 205 Reset Content\r\nContent-Length: 100\r\n\r\npartial');
    });

    try {
      const controller = new AbortController();
      const response = await pinnedHttpsRequest(
        rawPinnedRequest(upstream.port, controller.signal),
        loopbackTlsFactory(PUBLIC_IPV4, {})
      );
      expect(response.status).toBe(205);
      expect(response.body).toBeNull();
      controller.abort();
      await expect(closesWithin(socketClosed.promise, 1_000)).resolves.toBe(true);
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      await upstream.close();
    }
  });

  it('closes an open-ended HTTP 205 response instead of draining it in the background', async () => {
    const socketClosed = Promise.withResolvers<void>();
    const upstream = await startHttpsServer(req => {
      req.socket.once('close', () => socketClosed.resolve());
      req.socket.write('HTTP/1.1 205 Reset Content\r\n\r\n');
    });

    try {
      const response = await pinnedHttpsRequest(
        rawPinnedRequest(upstream.port),
        loopbackTlsFactory(PUBLIC_IPV4, {})
      );
      expect(response.status).toBe(205);
      expect(response.body).toBeNull();
      await expect(closesWithin(socketClosed.promise, 1_000)).resolves.toBe(true);
    } finally {
      await upstream.close();
    }
  });

  it.each([204, 304])(
    'returns a null-body HTTP %i response and tolerates an IncomingMessage error event',
    async status => {
      const incoming = new EventEmitter() as EventEmitter & {
        rawHeaders: string[];
        statusCode: number;
        statusMessage: string;
        resume: ReturnType<typeof vi.fn>;
        destroy: ReturnType<typeof vi.fn>;
      };
      incoming.rawHeaders = ['x-test', 'value'];
      incoming.statusCode = status;
      incoming.statusMessage = status === 204 ? 'No Content' : 'Not Modified';
      incoming.resume = vi.fn();
      incoming.destroy = vi.fn();

      const upstream = new EventEmitter() as EventEmitter & {
        end: (body: Buffer) => void;
        destroy: ReturnType<typeof vi.fn>;
      };
      upstream.end = () => {
        queueMicrotask(() => upstream.emit('response', incoming));
      };
      upstream.destroy = vi.fn();

      const factory: HttpsRequestFactory = () => upstream as unknown as ClientRequest;
      const response = await pinnedHttpsRequest(rawPinnedRequest(443), factory);

      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
      expect(response.headers.get('x-test')).toBe('value');
      expect(incoming.resume).toHaveBeenCalledTimes(1);
      expect(incoming.destroy).not.toHaveBeenCalled();
      expect(() => incoming.emit('error', new Error('upstream stream reset'))).not.toThrow();
    }
  );
});

describe('DNS resolution cache and in-flight coalescing', () => {
  afterEach(() => {
    clearUpstreamDnsCache();
    vi.restoreAllMocks();
  });

  it('caches verified public answers per normalized host, scopes by resolver, and copies defensively', async () => {
    const resolve = vi.fn<ResolveHostAddresses>(async () => [PUBLIC_IPV4, PUBLIC_IPV6]);

    const first = await validateAndResolveUpstreamUrl('https://LLM.Example.COM./v1', {
      resolveHostAddresses: resolve,
    });
    const second = await validateAndResolveUpstreamUrl('https://llm.example.com/v2', {
      resolveHostAddresses: resolve,
    });
    const third = await validateAndResolveUpstreamUrl('https://llm.example.com/v3', {
      resolveHostAddresses: resolve,
    });

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ allowed: true, addresses: [PUBLIC_IPV4, PUBLIC_IPV6] });
    expect(third).toMatchObject({ allowed: true, addresses: [PUBLIC_IPV4, PUBLIC_IPV6] });
    if (!first.allowed || !second.allowed || !third.allowed) {
      throw new Error('expected allowed decisions');
    }
    expect(first.addresses).not.toBe(second.addresses);
    (first.addresses as string[]).push('127.0.0.1');
    expect(second.addresses).toEqual([PUBLIC_IPV4, PUBLIC_IPV6]);
    expect(third.addresses).toEqual([PUBLIC_IPV4, PUBLIC_IPV6]);

    const otherResolver = vi.fn<ResolveHostAddresses>(async () => [PUBLIC_IPV6]);
    await expect(
      validateAndResolveUpstreamUrl('https://llm.example.com/v1', {
        resolveHostAddresses: otherResolver,
      })
    ).resolves.toMatchObject({ allowed: true, addresses: [PUBLIC_IPV6] });
    expect(otherResolver).toHaveBeenCalledTimes(1);
  });

  it('expires cached answers after the short TTL', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const resolve = vi.fn<ResolveHostAddresses>(async () => [PUBLIC_IPV4]);
    const url = 'https://ttl.example.test/v1';

    await validateAndResolveUpstreamUrl(url, { resolveHostAddresses: resolve });
    now += 29_999;
    await validateAndResolveUpstreamUrl(url, { resolveHostAddresses: resolve });
    expect(resolve).toHaveBeenCalledTimes(1);
    now += 1;
    await validateAndResolveUpstreamUrl(url, { resolveHostAddresses: resolve });
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('bounds the cache with LRU eviction', async () => {
    const resolve = vi.fn<ResolveHostAddresses>(async () => [PUBLIC_IPV4]);

    for (let index = 0; index < 513; index += 1) {
      await expect(
        validateAndResolveUpstreamUrl(`https://h${index}.lru.example.test/v1`, {
          resolveHostAddresses: resolve,
        })
      ).resolves.toMatchObject({ allowed: true });
    }
    expect(resolve).toHaveBeenCalledTimes(513);

    await validateAndResolveUpstreamUrl('https://h1.lru.example.test/v1', {
      resolveHostAddresses: resolve,
    });
    expect(resolve).toHaveBeenCalledTimes(513);
    await validateAndResolveUpstreamUrl('https://h0.lru.example.test/v1', {
      resolveHostAddresses: resolve,
    });
    expect(resolve).toHaveBeenCalledTimes(514);
  });

  it('never caches failures, empty answers, or non-public addresses', async () => {
    const notFound = vi.fn<ResolveHostAddresses>(async () => {
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        validateAndResolveUpstreamUrl('https://missing.example.test/v1', {
          resolveHostAddresses: notFound,
        })
      ).resolves.toEqual({ allowed: false, violation: 'dns_lookup_failed' });
    }
    expect(notFound).toHaveBeenCalledTimes(2);

    const empty = vi.fn<ResolveHostAddresses>(async () => []);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        validateAndResolveUpstreamUrl('https://empty.example.test/v1', {
          resolveHostAddresses: empty,
        })
      ).resolves.toEqual({ allowed: false, violation: 'dns_lookup_failed' });
    }
    expect(empty).toHaveBeenCalledTimes(2);

    const mixed = vi.fn<ResolveHostAddresses>(async () => [PUBLIC_IPV4, '127.0.0.1']);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        validateAndResolveUpstreamUrl('https://mixed.example.test/v1', {
          resolveHostAddresses: mixed,
        })
      ).resolves.toEqual({ allowed: false, violation: 'non_public_address' });
    }
    expect(mixed).toHaveBeenCalledTimes(2);
  });

  it('clears cached answers and prevents in-flight lookups from repopulating after invalidation', async () => {
    const resolve = vi.fn<ResolveHostAddresses>(async () => [PUBLIC_IPV4]);
    await validateAndResolveUpstreamUrl('https://clear.example.test/v1', {
      resolveHostAddresses: resolve,
    });
    clearUpstreamDnsCache();
    await validateAndResolveUpstreamUrl('https://clear.example.test/v1', {
      resolveHostAddresses: resolve,
    });
    expect(resolve).toHaveBeenCalledTimes(2);

    const deferred = Promise.withResolvers<string[]>();
    const midFlight = vi.fn<ResolveHostAddresses>(() => deferred.promise);
    const pending = validateAndResolveUpstreamUrl('https://inflight.example.test/v1', {
      resolveHostAddresses: midFlight,
    });
    await new Promise(resolveTick => setImmediate(resolveTick));
    clearUpstreamDnsCache();
    deferred.resolve([PUBLIC_IPV4]);
    await expect(pending).resolves.toMatchObject({ allowed: true });

    const another = Promise.withResolvers<string[]>();
    midFlight.mockImplementationOnce(() => another.promise);
    const refetch = validateAndResolveUpstreamUrl('https://inflight.example.test/v1', {
      resolveHostAddresses: midFlight,
    });
    await new Promise(resolveTick => setImmediate(resolveTick));
    expect(midFlight).toHaveBeenCalledTimes(2);
    another.resolve([PUBLIC_IPV4]);
    await expect(refetch).resolves.toMatchObject({ allowed: true });
  });

  it('coalesces concurrent lookups and isolates a single waiter abort', async () => {
    const deferred = Promise.withResolvers<string[]>();
    let observedSignal: AbortSignal | undefined;
    const resolve = vi.fn<ResolveHostAddresses>((_hostname, signal) => {
      observedSignal = signal;
      return deferred.promise;
    });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const abortReason = new Error('first waiter left');

    const first = validateAndResolveUpstreamUrl('https://coalesce.example.test/v1', {
      resolveHostAddresses: resolve,
      signal: firstController.signal,
    });
    const second = validateAndResolveUpstreamUrl('https://coalesce.example.test/v1', {
      resolveHostAddresses: resolve,
      signal: secondController.signal,
    });
    await new Promise(resolveTick => setImmediate(resolveTick));
    expect(resolve).toHaveBeenCalledTimes(1);

    const firstRejected = expect(first).rejects.toBe(abortReason);
    firstController.abort(abortReason);
    await firstRejected;
    expect(observedSignal?.aborted).toBe(false);
    expect(resolve).toHaveBeenCalledTimes(1);

    deferred.resolve([PUBLIC_IPV4]);
    await expect(second).resolves.toMatchObject({ allowed: true, addresses: [PUBLIC_IPV4] });
  });

  it('cancels the underlying lookup only when every waiter aborts', async () => {
    let observedSignal: AbortSignal | undefined;
    const resolve = vi.fn<ResolveHostAddresses>((_hostname, signal) => {
      observedSignal = signal;
      return new Promise<string[]>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const firstReason = new Error('first reason');
    const secondReason = new Error('second reason');

    const first = validateAndResolveUpstreamUrl('https://all-abort.example.test/v1', {
      resolveHostAddresses: resolve,
      signal: firstController.signal,
    });
    const second = validateAndResolveUpstreamUrl('https://all-abort.example.test/v1', {
      resolveHostAddresses: resolve,
      signal: secondController.signal,
    });
    await new Promise(resolveTick => setImmediate(resolveTick));
    expect(resolve).toHaveBeenCalledTimes(1);

    const firstRejected = expect(first).rejects.toBe(firstReason);
    firstController.abort(firstReason);
    await firstRejected;
    expect(observedSignal?.aborted).toBe(false);

    const secondRejected = expect(second).rejects.toBe(secondReason);
    secondController.abort(secondReason);
    await secondRejected;
    expect(observedSignal?.aborted).toBe(true);
    await new Promise(resolveTick => setImmediate(resolveTick));
  });
});

describe('pinnedHttpsRequest keep-alive agent pool', () => {
  afterEach(() => {
    clearUpstreamAgentPool({ destroy: true });
    vi.restoreAllMocks();
  });

  function pinnedRequest(
    url: string,
    addresses: readonly string[] = [PUBLIC_IPV4],
    hostname = TLS_HOST
  ): PinnedUpstreamRequest {
    return {
      url: new URL(url),
      hostname,
      addresses,
      method: 'POST',
      headers: new Headers(),
      body: '{}',
      signal: new AbortController().signal,
    };
  }

  async function captureAgent(request: PinnedUpstreamRequest): Promise<HttpsAgent> {
    let captured: unknown;
    const factory: HttpsRequestFactory = options => {
      captured = options.agent;
      throw new Error('capture only');
    };
    await expect(pinnedHttpsRequest(request, factory)).rejects.toThrow(TypeError);
    expect(captured).toBeInstanceOf(HttpsAgent);
    const agent = captured as HttpsAgent;
    expect((agent as unknown as { keepAlive: boolean }).keepAlive).toBe(true);
    expect(agent.maxSockets).toBe(Number.POSITIVE_INFINITY);
    expect(agent.maxFreeSockets).toBe(4);
    expect(
      (agent as unknown as { options?: { timeout?: number } }).options?.timeout
    ).toBeUndefined();
    return agent;
  }

  it('times out only idle sockets and leaves active request sockets untimed', async () => {
    const agent = await captureAgent(
      pinnedRequest(
        `https://idle-timeout.example.test:8443/v1`,
        [PUBLIC_IPV4],
        'idle-timeout.example.test'
      )
    );
    class FakeSocket extends EventEmitter {
      timeout = 0;
      destroyed = false;
      setKeepAlive = vi.fn();
      unref = vi.fn();
      ref = vi.fn();
      setTimeout(ms: number) {
        this.timeout = ms;
        return this;
      }
      destroy() {
        this.destroyed = true;
      }
    }
    const idleSocket = new FakeSocket() as unknown as TLSSocket;
    expect(agent.keepSocketAlive(idleSocket)).toBe(true);
    expect((idleSocket as unknown as FakeSocket).timeout).toBe(60_000);
    expect(idleSocket.listenerCount('timeout')).toBe(1);
    idleSocket.emit('timeout');
    expect((idleSocket as unknown as FakeSocket).destroyed).toBe(true);

    const reusedSocket = new FakeSocket() as unknown as TLSSocket;
    expect(agent.keepSocketAlive(reusedSocket)).toBe(true);
    expect(reusedSocket.listenerCount('timeout')).toBe(1);
    agent.reuseSocket(reusedSocket, {} as never);
    expect((reusedSocket as unknown as FakeSocket).timeout).toBe(0);
    expect(reusedSocket.listenerCount('timeout')).toBe(0);
    reusedSocket.emit('timeout');
    expect((reusedSocket as unknown as FakeSocket).destroyed).toBe(false);

    // Reusing the same socket must not accumulate timeout handlers.
    agent.keepSocketAlive(reusedSocket);
    expect(reusedSocket.listenerCount('timeout')).toBe(1);
  });

  it('reuses one agent for identical origin, SNI, and address sets regardless of order or duplicates', async () => {
    const first = await captureAgent(
      pinnedRequest(`https://${TLS_HOST}:8443/v1`, [PUBLIC_IPV4, PUBLIC_IPV6])
    );
    const second = await captureAgent(
      pinnedRequest(`https://${TLS_HOST.toUpperCase()}:8443/v2`, [
        PUBLIC_IPV6,
        PUBLIC_IPV4,
        PUBLIC_IPV4,
      ])
    );
    expect(second).toBe(first);

    const differentPort = await captureAgent(
      pinnedRequest(`https://${TLS_HOST}:8444/v1`, [PUBLIC_IPV4, PUBLIC_IPV6])
    );
    const differentHost = await captureAgent(
      pinnedRequest(`https://other.example.test:8443/v1`, [PUBLIC_IPV4], 'other.example.test')
    );
    const differentAddresses = await captureAgent(
      pinnedRequest(`https://${TLS_HOST}:8443/v1`, [PUBLIC_IPV6])
    );
    expect(new Set([first, differentPort, differentHost, differentAddresses]).size).toBe(4);
  });

  it('evicts the least recently used agent when the pool is full and drains its idle sockets', async () => {
    const agents: HttpsAgent[] = [];
    for (let index = 0; index < 64; index += 1) {
      const hostname = `pool-${index}.example.test`;
      agents.push(
        await captureAgent(pinnedRequest(`https://${hostname}:8443/v1`, [PUBLIC_IPV4], hostname))
      );
    }
    const firstAgain = await captureAgent(
      pinnedRequest(`https://pool-0.example.test:8443/v1`, [PUBLIC_IPV4], 'pool-0.example.test')
    );
    expect(firstAgain).toBe(agents[0]);

    const extra = await captureAgent(
      pinnedRequest(`https://pool-64.example.test:8443/v1`, [PUBLIC_IPV4], 'pool-64.example.test')
    );
    expect(extra).not.toBe(agents[1]);
    expect(agents[1]?.maxFreeSockets).toBe(0);

    const firstStillCached = await captureAgent(
      pinnedRequest(`https://pool-0.example.test:8443/v1`, [PUBLIC_IPV4], 'pool-0.example.test')
    );
    expect(firstStillCached).toBe(agents[0]);
  });

  it('expires idle agents after a sliding TTL and invalidates them explicitly', async () => {
    let now = 5_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const request = pinnedRequest(
      `https://ttl-agent.example.test:8443/v1`,
      [PUBLIC_IPV4],
      'ttl-agent.example.test'
    );

    const first = await captureAgent(request);
    now += 299_999;
    expect(await captureAgent(request)).toBe(first);
    // A hit refreshes the sliding TTL: the agent survives past the original deadline.
    now += 1;
    expect(await captureAgent(request)).toBe(first);
    now += 300_000;
    const expired = await captureAgent(request);
    expect(expired).not.toBe(first);
    expect(first.maxFreeSockets).toBe(0);

    const destroySpy = vi.spyOn(expired, 'destroy');
    clearUpstreamAgentPool();
    expect(destroySpy).not.toHaveBeenCalled();
    expect(expired.maxFreeSockets).toBe(0);
    const afterClear = await captureAgent(request);
    expect(afterClear).not.toBe(expired);

    const destroyAfterClear = vi.spyOn(afterClear, 'destroy');
    clearUpstreamAgentPool({ destroy: true });
    expect(destroyAfterClear).toHaveBeenCalledTimes(1);
  });

  it('reuses one TLS connection across sequential requests to the same origin', async () => {
    let connections = 0;
    let requests = 0;
    const upstream = await startHttpsServer((_req, res) => {
      requests += 1;
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    });
    upstream.server.on('connection', () => {
      connections += 1;
    });

    const observedAgents: unknown[] = [];
    const factory: HttpsRequestFactory = options => {
      observedAgents.push(options.agent);
      const pinnedLookup = options.lookup as LookupFunction;
      const redirectedLookup: LookupFunction = (hostname, lookupOptions, callback) => {
        pinnedLookup(hostname, lookupOptions, (error, address, family) => {
          if (error) {
            callback(error, '');
            return;
          }
          if (lookupOptions.all === true) {
            callback(null, [{ address: '127.0.0.1', family: 4 }]);
            return;
          }
          expect(address).toBe(PUBLIC_IPV4);
          expect(family).toBe(4);
          callback(null, '127.0.0.1', 4);
        });
      };
      return httpsRequest({ ...options, ca: tlsCert, lookup: redirectedLookup });
    };

    try {
      const request = pinnedRequest(`https://${TLS_HOST}:${upstream.port}/v1`);
      for (let index = 0; index < 3; index += 1) {
        const response = await pinnedHttpsRequest(request, factory);
        expect(response.status).toBe(200);
        await expect(response.text()).resolves.toBe('ok');
      }
      expect(requests).toBe(3);
      expect(observedAgents).toHaveLength(3);
      expect(observedAgents[1]).toBe(observedAgents[0]);
      expect(observedAgents[2]).toBe(observedAgents[0]);
      expect(connections).toBe(1);
    } finally {
      await upstream.close();
    }
  });
});
