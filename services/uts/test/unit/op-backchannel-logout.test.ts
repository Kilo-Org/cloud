import { OIDC_BACKCHANNEL_LOGOUT_EVENT, UTS_LOGOUT_TOKEN_JWT_TYPE } from '@kilocode/uts-contracts';
import { createHash } from 'node:crypto';
import { SignJWT, decodeJwt, decodeProtectedHeader, generateKeyPair } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_BACKCHANNEL_LOGOUT_TARGETS,
  dispatchBackchannelLogouts,
  sendBackchannelLogout,
} from '../../src/oauth/backchannel-logout-dispatch';
import {
  ClientMetadataSchema,
  backchannelLogoutUriOfDocument,
  backchannelLogoutUrlProblem,
} from '../../src/third-party/metadata';
import type { LogoutTokenSignerAccess } from '../../src/token/mint';

const ISSUER = 'https://uts.kiloapps.io';
const CLIENT_ID = 'https://rp.example.com/client.json';
const LOGOUT_URI = 'https://rp.example.com/oidc/backchannel-logout';

const config = {
  environment: 'production' as const,
  endpoints: { issuer: ISSUER, jwksUri: `${ISSUER}/jwks` },
} as never;

const PUBLIC_IPV4 = [93, 184, 216, 34].join('.');
const PUBLIC_IPV6 = [0x2606, 0x2800, 0x220, 0x1, 0x248, 0x1893, 0x25c8, 0x1946]
  .map(word => word.toString(16))
  .join(':');
const PRIVATE_IPV4 = [10, 0, 0, 8].join('.');
const RFC1918_IPV4 = [192, 168, 1, 5].join('.');
const LOOPBACK_IPV6 = ['', '', '1'].join(':');
const ULA_IPV6 = ['fd00', '', '1'].join(':');
const LINK_LOCAL_IPV6 = ['fe80', '', '1'].join(':');
const ARPA_LOOPBACK_HOST = `https://${[1, 0, 0, 127].join('.')}.in-addr.arpa/logout`;

function dohAnswer(
  name: string,
  type: 'A' | 'AAAA',
  addresses: string[] | undefined,
  overrides: Record<string, unknown> = {}
): Response {
  const recordType = type === 'A' ? 1 : 28;
  return Response.json({
    Status: 0,
    TC: false,
    Question: [{ name: `${name}.`, type: recordType }],
    ...(addresses === undefined
      ? {}
      : { Answer: addresses.map(data => ({ type: recordType, data })) }),
    ...overrides,
  });
}

type FetchHandlers = {
  A: (name: string) => Response | Promise<Response>;
  AAAA: (name: string) => Response | Promise<Response>;
  POST: (url: string, init: RequestInit | undefined) => Response | Promise<Response>;
  onRequest?: (url: string, init: RequestInit | undefined) => void;
};

function dohStubFetch(handlers: FetchHandlers): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    handlers.onRequest?.(url, init);
    const parsed = new URL(url);
    if (parsed.hostname === 'cloudflare-dns.com') {
      const name = parsed.searchParams.get('name') ?? '';
      const type = parsed.searchParams.get('type');
      if (type === 'A') return handlers.A(name);
      if (type === 'AAAA') return handlers.AAAA(name);
      return new Response(null, { status: 400 });
    }
    return handlers.POST(url, init);
  }) as typeof fetch;
}

const okPost = () => new Response(null, { status: 200 });

function publicDnsFetch(
  callback: (url: string, init?: RequestInit) => Response | Promise<Response> = okPost
): typeof fetch {
  return dohStubFetch({
    A: name => dohAnswer(name, 'A', [PUBLIC_IPV4]),
    AAAA: name => dohAnswer(name, 'AAAA', []),
    POST: callback,
  });
}

describe('OIDC OP Back-Channel Logout 1.0', () => {
  it('validates backchannel_logout_uri in CIMD metadata with public-HTTPS SSRF guards', () => {
    const valid = ClientMetadataSchema.safeParse({
      client_id: CLIENT_ID,
      client_name: 'Example RP',
      redirect_uris: ['https://rp.example.com/callback'],
      backchannel_logout_uri: LOGOUT_URI,
      backchannel_logout_session_required: true,
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(backchannelLogoutUriOfDocument(valid.data)).toBe(LOGOUT_URI);
    }
    // Spec-legal Back-Channel Logout 1.0 §2.2 URIs with root path, port, or query are admitted.
    for (const specValid of [
      'https://rp.example.com/',
      'https://rp.example.com:8443/logout?tenant=a',
    ]) {
      expect(backchannelLogoutUriOfDocument({ backchannel_logout_uri: specValid })).toBe(specValid);
    }
    expect(backchannelLogoutUrlProblem(ARPA_LOOPBACK_HOST)).toBe('names a private host');

    // Every spelling of one receiver gives the canonical URL, so the outbox sees one host.
    for (const spelling of [
      'HTTPS://RP.Example.com/oidc/backchannel-logout',
      'https:\\\\rp.example.com\\oidc\\backchannel-logout',
      'https://rp%2Eexample.com/oidc/backchannel-logout',
      'https://rp.example.com:443/oidc/backchannel-logout',
    ]) {
      expect(backchannelLogoutUriOfDocument({ backchannel_logout_uri: spelling }), spelling).toBe(
        LOGOUT_URI
      );
    }
    const overlong = `https://rp.example.com/${'é'.repeat(1_000)}`;
    expect(backchannelLogoutUrlProblem(overlong)).toBe('too long');
    expect(backchannelLogoutUriOfDocument({ backchannel_logout_uri: overlong })).toBeNull();

    // Unsafe backchannel_logout_uri values never brick the CIMD document itself, while
    // backchannelLogoutUriOfDocument fails closed (`null`) at outbound dispatch time.
    for (const badUri of [
      'http://rp.example.com/logout',
      'https://127.0.0.1/logout',
      'https://localhost/logout',
      'https://internal.local/logout',
      'https://uts.kiloapps.io/logout',
      `https://${'user'}:${'pass'}@rp.example.com/logout`,
      'https://rp.example.com/logout#frag',
    ]) {
      const parsed = ClientMetadataSchema.safeParse({
        client_id: CLIENT_ID,
        client_name: 'Example RP',
        redirect_uris: ['https://rp.example.com/callback'],
        backchannel_logout_uri: badUri,
      });
      expect(parsed.success).toBe(true);
      expect(backchannelLogoutUriOfDocument({ backchannel_logout_uri: badUri })).toBeNull();
    }
  });

  it('asks for the algorithm the client names, and logs each ES384 token once signed', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const target = {
        clientId: CLIENT_ID,
        subject: 'user-1',
        sid: crypto.randomUUID(),
        backchannelLogoutUri: LOGOUT_URI,
      };
      const signLogoutToken = vi.fn<LogoutTokenSignerAccess>(async () => ({
        status: 'signed',
        token: 'eyJ.e30.sig',
      }));
      const deps = {
        config,
        signLogoutToken,
        fetchImpl: publicDnsFetch(),
      };
      await sendBackchannelLogout(target, deps);
      expect(signLogoutToken.mock.lastCall?.[1]).toBeUndefined();
      expect(logs).not.toHaveBeenCalled();

      await sendBackchannelLogout({ ...target, signedResponseAlg: 'ML-DSA-87' }, deps);
      expect(signLogoutToken.mock.lastCall?.[1]).toEqual({ alg: 'ML-DSA-87' });
      expect(logs).not.toHaveBeenCalled();

      const optedIn = { ...target, signedResponseAlg: 'ES384' as const };
      expect(await sendBackchannelLogout(optedIn, deps)).toMatchObject({ status: 'sent' });
      expect(signLogoutToken.mock.lastCall?.[1]).toEqual({ alg: 'ES384' });
      expect(logs.mock.calls).toEqual([
        [
          JSON.stringify({
            event: 'uts.oidc.legacy_alg_used',
            tokenKind: 'logout_token',
            alg: 'ES384',
            clientHost: 'rp.example.com',
            clientRef: `sha256:${createHash('sha256').update(CLIENT_ID).digest('base64url')}`,
          }),
        ],
      ]);
      expect(String(logs.mock.calls[0]?.[0])).not.toContain(CLIENT_ID);

      // No token was signed, so nothing is logged and the outbox can retry.
      logs.mockClear();
      signLogoutToken.mockResolvedValueOnce({ status: 'unavailable' });
      expect(await sendBackchannelLogout(optedIn, deps)).toEqual({
        clientId: CLIENT_ID,
        status: 'failed',
        reason: 'unavailable',
      });
      expect(logs).not.toHaveBeenCalled();
    } finally {
      logs.mockRestore();
    }
  });

  it('signs and POSTs a spec-compliant logout+jwt without nonce, never follows redirects, and bounds fanout', async () => {
    const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const posted: Array<{
      url: string;
      method?: string;
      redirect?: string;
      body: string;
    }> = [];
    const fetcher = publicDnsFetch((url, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      posted.push({
        url,
        method: init?.method,
        redirect: init?.redirect,
        body,
      });
      return new Response(null, { status: 200 });
    });

    const sid = crypto.randomUUID();
    const outcome = await sendBackchannelLogout(
      { clientId: CLIENT_ID, subject: 'user-1', sid, backchannelLogoutUri: LOGOUT_URI },
      {
        config,
        signLogoutToken: async claims => ({
          status: 'signed',
          token: await new SignJWT(claims as unknown as Record<string, unknown>)
            .setProtectedHeader({
              alg: 'EdDSA',
              typ: UTS_LOGOUT_TOKEN_JWT_TYPE,
              kid: 'uts-token-00-k',
            })
            .sign(pair.privateKey),
        }),
        fetchImpl: fetcher,
        nowSeconds: () => 1_800_000_000,
      }
    );
    expect(posted).toHaveLength(1);
    expect(posted[0].method).toBe('POST');
    expect(posted[0].redirect).toBe('manual');
    const token = new URLSearchParams(posted[0].body).get('logout_token');
    expect(token).toBeTruthy();
    const header = decodeProtectedHeader(token!);
    const claims = decodeJwt(token!);
    expect(outcome).toEqual({
      clientId: CLIENT_ID,
      status: 'sent',
      httpStatus: 200,
      tokenJti: claims.jti,
    });
    expect(header.typ).toBe(UTS_LOGOUT_TOKEN_JWT_TYPE);
    expect(claims).toMatchObject({
      iss: ISSUER,
      sub: 'user-1',
      aud: CLIENT_ID,
      sid,
      events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {} },
    });
    expect('nonce' in claims).toBe(false);

    // Refuses unsafe URI before signing or fetching.
    const refused = await sendBackchannelLogout(
      {
        clientId: CLIENT_ID,
        subject: 'user-1',
        sid,
        backchannelLogoutUri: 'https://127.0.0.1/logout',
      },
      {
        config,
        signLogoutToken: async () => {
          throw new Error('must not sign for unsafe URI');
        },
        fetchImpl: fetcher,
      }
    );
    expect(refused.status).toBe('refused');

    // Deduplicates duplicate (clientId, sid) targets before dispatching.
    posted.length = 0;
    const many = Array.from({ length: MAX_BACKCHANNEL_LOGOUT_TARGETS + 5 }, (_, i) => ({
      clientId: `https://rp${i}.example.com/client.json`,
      subject: 'user-1',
      sid: `sid-${i}`,
      backchannelLogoutUri: `https://rp${i}.example.com/logout`,
    }));
    const deduped = await dispatchBackchannelLogouts([many[0], many[0], many[1]], {
      config,
      signLogoutToken: async () => ({ status: 'signed', token: 'eyJ.e30.sig' }),
      fetchImpl: fetcher,
    });
    expect(deduped).toHaveLength(2);
    expect(posted).toHaveLength(2);

    // Caps fanout at MAX_BACKCHANNEL_LOGOUT_TARGETS.
    posted.length = 0;
    const outcomes = await dispatchBackchannelLogouts(many, {
      config,
      signLogoutToken: async () => ({ status: 'signed', token: 'eyJ.e30.sig' }),
      fetchImpl: fetcher,
    });
    expect(outcomes).toHaveLength(MAX_BACKCHANNEL_LOGOUT_TARGETS);
    expect(posted).toHaveLength(MAX_BACKCHANNEL_LOGOUT_TARGETS);
  });

  it('resolves both A and AAAA records with DNS-over-HTTPS before signing, auditing, or posting', async () => {
    const target = {
      clientId: CLIENT_ID,
      subject: 'user-1',
      sid: crypto.randomUUID(),
      backchannelLogoutUri: 'https://rp.example.com:8443/logout?tenant=a',
    };
    const dnsRequests: Array<{
      url: string;
      accept: string | null;
      redirect: string | undefined;
    }> = [];
    const posts: Array<{ url: string; redirect: string | undefined }> = [];
    const signLogoutToken = vi.fn<LogoutTokenSignerAccess>(async () => ({
      status: 'signed',
      token: 'eyJ.e30.sig',
    }));
    const auditIssuance = vi.fn(async () => undefined);
    const fetcher = dohStubFetch({
      A: name => dohAnswer(name, 'A', [PUBLIC_IPV4]),
      AAAA: name => dohAnswer(name, 'AAAA', [PUBLIC_IPV6]),
      POST: (url, init) => {
        posts.push({ url, redirect: init?.redirect });
        return new Response(null, { status: 200 });
      },
      onRequest: (url, init) => {
        if (new URL(url).hostname !== 'cloudflare-dns.com') return;
        dnsRequests.push({
          url,
          accept: new Headers(init?.headers).get('accept'),
          redirect: init?.redirect,
        });
      },
    });
    const outcome = await sendBackchannelLogout(target, {
      config,
      signLogoutToken,
      auditIssuance,
      fetchImpl: fetcher,
    });
    expect(outcome).toMatchObject({ status: 'sent', httpStatus: 200 });
    expect(dnsRequests).toHaveLength(2);
    expect(
      dnsRequests.map(request => new URL(request.url).searchParams.get('type')).sort()
    ).toEqual(['A', 'AAAA']);
    for (const request of dnsRequests) {
      expect(request.url.startsWith('https://cloudflare-dns.com/dns-query?')).toBe(true);
      expect(new URL(request.url).searchParams.get('name')).toBe('rp.example.com');
      expect(request.accept).toBe('application/dns-json');
      expect(request.redirect).toBe('manual');
    }
    expect(posts).toEqual([{ url: target.backchannelLogoutUri, redirect: 'manual' }]);

    const refusedCases: Array<[string, { a: string[]; aaaa: string[] }]> = [
      ['loopback IPv4', { a: ['127.0.0.1'], aaaa: [] }],
      ['private IPv4', { a: [PRIVATE_IPV4], aaaa: [] }],
      ['mixed public and private IPv4', { a: [PUBLIC_IPV4, RFC1918_IPV4], aaaa: [] }],
      ['loopback IPv6', { a: [], aaaa: [LOOPBACK_IPV6] }],
      ['ULA IPv6', { a: [], aaaa: [ULA_IPV6] }],
      ['mixed public and private IPv6', { a: [PUBLIC_IPV4], aaaa: [PUBLIC_IPV6, LINK_LOCAL_IPV6] }],
      ['malformed record', { a: ['not-an-ip'], aaaa: [] }],
    ];
    for (const [label, records] of refusedCases) {
      const sign = vi.fn<LogoutTokenSignerAccess>(async () => ({
        status: 'signed',
        token: 'eyJ.e30.sig',
      }));
      const audit = vi.fn(async () => undefined);
      const post = vi.fn(async () => new Response(null, { status: 200 }));
      const result = await sendBackchannelLogout(target, {
        config,
        signLogoutToken: sign,
        auditIssuance: audit,
        fetchImpl: dohStubFetch({
          A: name => dohAnswer(name, 'A', records.a),
          AAAA: name => dohAnswer(name, 'AAAA', records.aaaa),
          POST: post,
        }),
      });
      expect(result, label).toEqual({
        clientId: CLIENT_ID,
        status: 'refused',
        reason: 'names a private host',
      });
      expect(sign, label).not.toHaveBeenCalled();
      expect(audit, label).not.toHaveBeenCalled();
      expect(post, label).not.toHaveBeenCalled();
    }

    const mismatchedQuestionType = (name: string, type: 'A' | 'AAAA') => {
      const recordType = type === 'A' ? 1 : 28;
      return dohAnswer(name, type, undefined, {
        Question: [{ name: `${name}.`, type: recordType === 1 ? 28 : 1 }],
      });
    };
    const failureCases: Array<[string, (name: string, type: 'A' | 'AAAA') => Response]> = [
      ['non-200', () => new Response(null, { status: 503 })],
      ['redirect', () => new Response(null, { status: 302 })],
      ['truncated', (name, type) => dohAnswer(name, type, undefined, { TC: true })],
      ['non-zero status', (name, type) => dohAnswer(name, type, [], { Status: 3 })],
      [
        'mismatched question name',
        (_name, type) => dohAnswer('other.example.com', type, undefined),
      ],
      ['mismatched question type', mismatchedQuestionType],
      ['invalid JSON', () => new Response('{', { status: 200 })],
      ['invalid UTF-8', () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 })],
      ['schema failure', () => Response.json({ Status: 0 })],
      ['oversized body', () => new Response('a'.repeat(33 * 1024), { status: 200 })],
    ];
    for (const [label, makeResponse] of failureCases) {
      const sign = vi.fn<LogoutTokenSignerAccess>(async () => ({
        status: 'signed',
        token: 'eyJ.e30.sig',
      }));
      const audit = vi.fn(async () => undefined);
      const post = vi.fn(async () => new Response(null, { status: 200 }));
      const result = await sendBackchannelLogout(target, {
        config,
        signLogoutToken: sign,
        auditIssuance: audit,
        fetchImpl: dohStubFetch({
          A: name => makeResponse(name, 'A'),
          AAAA: name => makeResponse(name, 'AAAA'),
          POST: post,
        }),
      });
      expect(result, label).toEqual({
        clientId: CLIENT_ID,
        status: 'failed',
        reason: 'network_error',
      });
      expect(sign, label).not.toHaveBeenCalled();
      expect(audit, label).not.toHaveBeenCalled();
      expect(post, label).not.toHaveBeenCalled();
    }

    const zeroRecordFetches: Array<[string, () => typeof fetch]> = [
      [
        'empty answers',
        () =>
          dohStubFetch({
            A: name => dohAnswer(name, 'A', []),
            AAAA: name => dohAnswer(name, 'AAAA', []),
            POST: async () => new Response(null, { status: 200 }),
          }),
      ],
      [
        'network error',
        () =>
          dohStubFetch({
            A: () => {
              throw new Error('dns down');
            },
            AAAA: name => dohAnswer(name, 'AAAA', []),
            POST: async () => new Response(null, { status: 200 }),
          }),
      ],
    ];
    for (const [label, makeFetch] of zeroRecordFetches) {
      const sign = vi.fn<LogoutTokenSignerAccess>(async () => ({
        status: 'signed',
        token: 'eyJ.e30.sig',
      }));
      const result = await sendBackchannelLogout(target, {
        config,
        signLogoutToken: sign,
        fetchImpl: makeFetch(),
      });
      expect(result, label).toEqual({
        clientId: CLIENT_ID,
        status: 'failed',
        reason: 'network_error',
      });
      expect(sign, label).not.toHaveBeenCalled();
    }

    const singleFamilyCases: Array<[string, FetchHandlers['A'], FetchHandlers['AAAA']]> = [
      [
        'IPv4-only',
        name => dohAnswer(name, 'A', [PUBLIC_IPV4]),
        name => dohAnswer(name, 'AAAA', undefined),
      ],
      [
        'IPv6-only',
        name => dohAnswer(name, 'A', undefined),
        name => dohAnswer(name, 'AAAA', [PUBLIC_IPV6]),
      ],
    ];
    for (const [label, a, aaaa] of singleFamilyCases) {
      const post = vi.fn(async () => new Response(null, { status: 200 }));
      const result = await sendBackchannelLogout(target, {
        config,
        signLogoutToken,
        fetchImpl: dohStubFetch({ A: a, AAAA: aaaa, POST: post }),
      });
      expect(result.status, label).toBe('sent');
      expect(post, label).toHaveBeenCalledOnce();
    }
  });

  it('audits Logout Token issuance before delivery and omits tokenJti when no token is signed', async () => {
    const events: string[] = [];
    const audited: unknown[] = [];
    const sid = crypto.randomUUID();
    const target = {
      clientId: CLIENT_ID,
      subject: 'user-1',
      sid,
      backchannelLogoutUri: LOGOUT_URI,
      signedResponseAlg: 'ML-DSA-87' as const,
    };

    const sent = await sendBackchannelLogout(target, {
      config,
      signLogoutToken: async () => {
        events.push('sign');
        return { status: 'signed', token: 'eyJ.e30.sig' };
      },
      auditIssuance: record => {
        events.push('audit');
        audited.push(record);
      },
      fetchImpl: publicDnsFetch(() => {
        events.push('fetch');
        return new Response(null, { status: 200 });
      }),
    });
    expect(events).toEqual(['sign', 'audit', 'fetch']);
    expect(sent.status).toBe('sent');
    expect(sent.status === 'sent' ? sent.tokenJti : undefined).toEqual(expect.any(String));
    expect(audited).toEqual([
      {
        environment: 'production',
        clientId: CLIENT_ID,
        subject: 'user-1',
        sid,
        jti: sent.status === 'sent' ? sent.tokenJti : '',
        alg: 'ML-DSA-87',
      },
    ]);

    // Delivery failures after signing still return tokenJti and emit the issuance audit.
    audited.length = 0;
    const failedPost = await sendBackchannelLogout(target, {
      config,
      signLogoutToken: async () => ({ status: 'signed', token: 'eyJ.e30.sig' }),
      auditIssuance: record => {
        audited.push(record);
      },
      fetchImpl: publicDnsFetch(() => new Response(null, { status: 503 })),
    });
    expect(failedPost).toEqual({
      clientId: CLIENT_ID,
      status: 'failed',
      reason: 'http_503',
      tokenJti: expect.any(String),
    });
    expect(audited).toHaveLength(1);

    // Pre-sign failures (signer unavailable or refused URI) never audit issuance or return tokenJti.
    audited.length = 0;
    const unavailable = await sendBackchannelLogout(target, {
      config,
      signLogoutToken: async () => ({ status: 'unavailable' }),
      auditIssuance: record => {
        audited.push(record);
      },
      fetchImpl: publicDnsFetch(),
    });
    expect(unavailable).toEqual({
      clientId: CLIENT_ID,
      status: 'failed',
      reason: 'unavailable',
    });
    expect('tokenJti' in unavailable).toBe(false);
    expect(audited).toEqual([]);
  });
});
