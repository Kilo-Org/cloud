import {
  GOOGLE_PLAY_INTEGRITY_ENDPOINTS,
  GOOGLE_PLAY_INTEGRITY_SCOPE,
  type PlayIntegrityEndpoints,
  type ServiceAccountKey,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { exportPKCS8, exportSPKI, generateKeyPair, importSPKI, jwtVerify } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type PlayVerdict,
  checkPlayVerdict,
  clearAccessTokens,
  parseCertificateDigest,
  playIntegrityDecoder,
} from '../../src/attest/play-integrity';
import {
  type PlayVerdictInput,
  playIntegrityToken,
  playVerdict,
} from '../../scripts/attest-standins';

/**
 * The Play Integrity step: the verdict checks against verdicts shaped like Google's
 * `decodeIntegrityToken` answer, and the decode port against a recording stand-in for Google's
 * token endpoint and API (no network).
 */

const PACKAGE = 'com.kilocode.kiloapp';
const DIGEST = new Uint8Array(32).fill(0xab);
const DIGEST_BASE64URL = Buffer.from(DIGEST).toString('base64url');
const REQUEST_HASH = Buffer.from(new Uint8Array(32).fill(1)).toString('base64');
const NOW = Date.UTC(2026, 10, 27, 12);

const expected = { packageName: PACKAGE, certificateDigests: [DIGEST], requestHash: REQUEST_HASH };

/** The verdict as Google's JSON carries it (`timestampMillis` a decimal string). */
function rawVerdict(overrides: Partial<PlayVerdictInput> = {}) {
  return playVerdict({
    requestHash: REQUEST_HASH,
    packageName: PACKAGE,
    certificateDigest: DIGEST_BASE64URL,
    timestampMillis: NOW - 2_000,
    ...overrides,
  });
}

/** The verdict as the decode port returns it after parsing. */
function verdict(overrides: Partial<PlayVerdictInput> = {}): PlayVerdict {
  const raw = rawVerdict(overrides);
  return {
    ...raw,
    requestDetails: {
      ...raw.requestDetails,
      timestampMillis: Number(raw.requestDetails.timestampMillis),
    },
  };
}

describe('shared Google Play Integrity configuration', () => {
  it('uses the canonical Google endpoints and OAuth scope', () => {
    expect(GOOGLE_PLAY_INTEGRITY_ENDPOINTS.tokenUri).toBe(
      new URL('/token', 'https://oauth2.googleapis.com').href
    );
    expect(GOOGLE_PLAY_INTEGRITY_ENDPOINTS.apiBase).toBe(
      new URL('/v1', 'https://playintegrity.googleapis.com').href
    );
    expect(GOOGLE_PLAY_INTEGRITY_SCOPE).toBe('https://www.googleapis.com/auth/playintegrity');
  });
});

describe('checkPlayVerdict', () => {
  it('passes a recent Play-recognized verdict for the package, signer and request hash', () => {
    expect(checkPlayVerdict(verdict(), expected, NOW)).toEqual({ status: 'verified' });
  });

  it.each([
    [
      'another request hash',
      { requestHash: Buffer.from('other').toString('base64') },
      'request_hash_mismatch',
    ],
    ['another package', { packageName: 'com.example.repackaged' }, 'package_mismatch'],
    ['a verdict over 5 minutes old', { timestampMillis: NOW - 6 * 60_000 }, 'stale'],
    ['a verdict from over a minute ahead', { timestampMillis: NOW + 2 * 60_000 }, 'stale'],
    [
      'an unrecognized app version',
      { appRecognitionVerdict: 'UNRECOGNIZED_VERSION' },
      'app_not_recognized',
    ],
    ['an unevaluated app', { appRecognitionVerdict: 'UNEVALUATED' }, 'app_not_recognized'],
    [
      'another signing certificate',
      { certificateDigest: Buffer.alloc(32, 1).toString('base64url') },
      'certificate_mismatch',
    ],
    [
      'basic integrity only',
      { deviceRecognitionVerdict: ['MEETS_BASIC_INTEGRITY'] },
      'device_integrity',
    ],
    ['no device verdict', { deviceRecognitionVerdict: [] }, 'device_integrity'],
  ])('refuses %s', (_name, overrides, reason) => {
    expect(checkPlayVerdict(verdict(overrides), expected, NOW)).toEqual({
      status: 'refused',
      reason,
    });
  });

  it('refuses a verdict whose request package differs from the app package', () => {
    const mixed = verdict();
    mixed.requestDetails.requestPackageName = 'com.example.other';
    expect(checkPlayVerdict(mixed, expected, NOW)).toEqual({
      status: 'refused',
      reason: 'package_mismatch',
    });
  });

  it('refuses an UNEVALUATED verdict with omitted appIntegrity.packageName as app_not_recognized', () => {
    const unevaluated = verdict({ appRecognitionVerdict: 'UNEVALUATED' });
    delete unevaluated.appIntegrity.packageName;
    delete unevaluated.appIntegrity.certificateSha256Digest;
    expect(checkPlayVerdict(unevaluated, expected, NOW)).toEqual({
      status: 'refused',
      reason: 'app_not_recognized',
    });
  });

  it('refuses a PLAY_RECOGNIZED verdict whose appIntegrity.packageName is missing or differs', () => {
    const mismatchedApp = verdict();
    mismatchedApp.appIntegrity.packageName = 'com.example.repackaged';
    expect(checkPlayVerdict(mismatchedApp, expected, NOW)).toEqual({
      status: 'refused',
      reason: 'package_mismatch',
    });

    const omittedApp = verdict();
    delete omittedApp.appIntegrity.packageName;
    expect(checkPlayVerdict(omittedApp, expected, NOW)).toEqual({
      status: 'refused',
      reason: 'package_mismatch',
    });
  });
});

describe('parseCertificateDigest', () => {
  it('reads Play Console hex, with or without colons, and base64url or base64', () => {
    const hex = Buffer.from(DIGEST).toString('hex');
    const colons = hex.toUpperCase().match(/../g)?.join(':') ?? '';
    for (const value of [hex, colons, DIGEST_BASE64URL, Buffer.from(DIGEST).toString('base64')]) {
      expect(parseCertificateDigest(value)).toEqual(DIGEST);
    }
  });

  it('refuses anything that is not 32 bytes', () => {
    for (const value of ['', 'abc', 'zz'.repeat(32), Buffer.alloc(20).toString('base64url')]) {
      expect(parseCertificateDigest(value)).toBeNull();
    }
  });
});

describe('playIntegrityDecoder', () => {
  afterEach(() => clearAccessTokens());

  const endpoints: PlayIntegrityEndpoints = {
    tokenUri: 'http://127.0.0.1:9/token',
    apiBase: 'http://127.0.0.1:9/v1',
  };

  async function serviceAccount(): Promise<{ key: ServiceAccountKey; publicPem: string }> {
    const pair = await generateKeyPair('RS256', { extractable: true });
    return {
      key: {
        clientEmail: 'uts-play-integrity@example-project.iam.gserviceaccount.com',
        privateKeyId: 'a'.repeat(40),
        privateKeyPem: await exportPKCS8(pair.privateKey),
      },
      publicPem: await exportSPKI(pair.publicKey),
    };
  }

  type Call = { url: string; body: string; authorization: string | null };

  /** Google's token endpoint and API, answering `decodeStatus` with `decodeBody`. */
  function standIn(decodeStatus: number | 'network', decodeBody: unknown = {}) {
    const calls: Call[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body =
        init?.body instanceof URLSearchParams
          ? init.body.toString()
          : typeof init?.body === 'string'
            ? init.body
            : '';
      calls.push({ url, body, authorization: new Headers(init?.headers).get('Authorization') });
      if (url === endpoints.tokenUri) {
        return Response.json({ access_token: `stand-in-${calls.length}`, expires_in: 3599 });
      }
      if (decodeStatus === 'network') throw new TypeError('network down');
      return Response.json(decodeBody, { status: decodeStatus });
    };
    return { calls, fetcher };
  }

  it('signs a service-account assertion, decodes, and reuses the access token', async () => {
    const { key, publicPem } = await serviceAccount();
    const { calls, fetcher } = standIn(200, { tokenPayloadExternal: rawVerdict() });
    const decode = playIntegrityDecoder({
      auth: { kind: 'service_account_key', key },
      packageName: PACKAGE,
      endpoints,
      fetcher,
      now: () => Date.now(),
    });
    const token = playIntegrityToken();
    expect(await decode(token)).toMatchObject({ status: 'decoded' });
    expect(await decode(playIntegrityToken())).toMatchObject({ status: 'decoded' });

    expect(calls.map(call => call.url)).toEqual([
      endpoints.tokenUri,
      `${endpoints.apiBase}/${PACKAGE}:decodeIntegrityToken`,
      `${endpoints.apiBase}/${PACKAGE}:decodeIntegrityToken`,
    ]);
    const assertion = new URLSearchParams(calls[0].body).get('assertion') ?? '';
    const { payload, protectedHeader } = await jwtVerify(
      assertion,
      await importSPKI(publicPem, 'RS256'),
      { issuer: key.clientEmail, audience: endpoints.tokenUri }
    );
    expect(protectedHeader).toMatchObject({ alg: 'RS256', kid: key.privateKeyId });
    expect(payload.scope).toBe('https://www.googleapis.com/auth/playintegrity');
    expect(JSON.parse(calls[1].body)).toEqual({ integrityToken: token });
    expect(calls[1].authorization).toBe('Bearer stand-in-1');
    expect(calls[2].authorization).toBe('Bearer stand-in-1');
  });

  it.each([
    [400, { error: { status: 'INVALID_ARGUMENT' } }, { status: 'invalid_token' }],
    [200, { tokenPayloadExternal: { requestDetails: {} } }, { status: 'invalid_token' }],
    [200, {}, { status: 'invalid_token' }],
    [429, {}, { status: 'unavailable', reason: 'quota' }],
    [503, {}, { status: 'unavailable', reason: 'upstream' }],
    ['network' as const, {}, { status: 'unavailable', reason: 'upstream' }],
  ])('answers Google %s with the right outcome', async (status, body, outcome) => {
    const { key } = await serviceAccount();
    const { fetcher } = standIn(status, body);
    const decode = playIntegrityDecoder({
      auth: { kind: 'service_account_key', key },
      packageName: PACKAGE,
      endpoints,
      fetcher,
      now: Date.now,
    });
    expect(await decode(playIntegrityToken())).toEqual(outcome);
  });

  it('answers a body read that fails after the status as retryable, and a malformed body as an invalid token', async () => {
    const { key } = await serviceAccount();
    let mode: 'aborted' | 'malformed' = 'aborted';
    const fetcher: typeof fetch = async input => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === endpoints.tokenUri) {
        return Response.json({ access_token: 'stand-in', expires_in: 3599 });
      }
      if (mode === 'aborted') {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new DOMException('the call timed out', 'AbortError'));
            },
          }),
          { status: 200 }
        );
      }
      return new Response('not JSON', { status: 200 });
    };
    const decode = playIntegrityDecoder({
      auth: { kind: 'service_account_key', key },
      packageName: PACKAGE,
      endpoints,
      fetcher,
      now: Date.now,
    });
    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'upstream',
    });
    mode = 'malformed';
    expect(await decode(playIntegrityToken())).toEqual({ status: 'invalid_token' });
  });

  it('answers retryable for oversized Google bodies and never follows a redirect', async () => {
    const { key } = await serviceAccount();
    const redirects: (string | undefined)[] = [];
    let oversized: 'token' | 'decode' = 'decode';
    const fetcher: typeof fetch = async (input, init) => {
      redirects.push(init?.redirect);
      const url = input instanceof Request ? input.url : input.toString();
      if (url === endpoints.tokenUri) {
        return oversized === 'token'
          ? new Response(JSON.stringify({ access_token: 'x'.repeat(20_000), expires_in: 3599 }), {
              status: 200,
            })
          : Response.json({ access_token: 'stand-in', expires_in: 3599 });
      }
      return new Response(
        JSON.stringify({ tokenPayloadExternal: rawVerdict(), pad: 'x'.repeat(70_000) }),
        { status: 200 }
      );
    };
    const decode = playIntegrityDecoder({
      auth: { kind: 'service_account_key', key },
      packageName: PACKAGE,
      endpoints,
      fetcher,
      now: Date.now,
    });
    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'upstream',
    });
    clearAccessTokens();
    oversized = 'token';
    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'credential',
    });
    expect(redirects).toEqual(['manual', 'manual', 'manual']);
  });

  it('refuses a redirect from the token endpoint without following it', async () => {
    const { key } = await serviceAccount();
    const redirects: (string | undefined)[] = [];
    const urls: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      redirects.push(init?.redirect);
      const url = input instanceof Request ? input.url : input.toString();
      urls.push(url);
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://redirect.invalid/token' },
      });
    };
    const decode = playIntegrityDecoder({
      auth: { kind: 'service_account_key', key },
      packageName: PACKAGE,
      endpoints,
      fetcher,
      now: Date.now,
    });
    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'credential',
    });
    expect(urls).toEqual([endpoints.tokenUri]);
    expect(redirects).toEqual(['manual']);
  });

  it('refuses a redirect from the decode endpoint without following it', async () => {
    const { key } = await serviceAccount();
    const redirects: (string | undefined)[] = [];
    const urls: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      redirects.push(init?.redirect);
      const url = input instanceof Request ? input.url : input.toString();
      urls.push(url);
      if (url === endpoints.tokenUri) {
        return Response.json({ access_token: 'stand-in', expires_in: 3599 });
      }
      return new Response(null, {
        status: 307,
        headers: { Location: 'https://redirect.invalid/decode' },
      });
    };
    const decode = playIntegrityDecoder({
      auth: { kind: 'service_account_key', key },
      packageName: PACKAGE,
      endpoints,
      fetcher,
      now: Date.now,
    });
    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'upstream',
    });
    expect(urls).toEqual([
      endpoints.tokenUri,
      `${endpoints.apiBase}/${PACKAGE}:decodeIntegrityToken`,
    ]);
    expect(redirects).toEqual(['manual', 'manual']);
  });

  it('drops an access token Google refuses, so the next decode gets a new one', async () => {
    const { key } = await serviceAccount();
    const refused = standIn(401);
    const decode = playIntegrityDecoder({
      auth: { kind: 'service_account_key', key },
      packageName: PACKAGE,
      endpoints,
      fetcher: refused.fetcher,
      now: Date.now,
    });
    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'credential',
    });
    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'credential',
    });
    expect(refused.calls.filter(call => call.url === endpoints.tokenUri)).toHaveLength(2);
  });

  it('waits out a 429 without calling Google again until the cooldown ends', async () => {
    const { key } = await serviceAccount();
    let now = NOW;
    const decodes: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === endpoints.tokenUri) {
        return Response.json({ access_token: 'stand-in', expires_in: 3599 });
      }
      decodes.push(typeof init?.body === 'string' ? init.body : '');
      return decodes.length === 1
        ? Response.json({}, { status: 429, headers: { 'Retry-After': '30' } })
        : Response.json({ tokenPayloadExternal: rawVerdict() });
    };
    const decode = playIntegrityDecoder({
      auth: { kind: 'service_account_key', key },
      packageName: PACKAGE,
      endpoints,
      fetcher,
      now: () => now,
    });
    const quota = { status: 'unavailable', reason: 'quota' };
    expect(await decode(playIntegrityToken())).toEqual(quota);
    now += 29_000;
    expect(await decode(playIntegrityToken())).toEqual(quota);
    expect(decodes).toHaveLength(1);
    now += 2_000;
    expect(await decode(playIntegrityToken())).toMatchObject({ status: 'decoded' });
    expect(decodes).toHaveLength(2);
  });

  it('shares one token exchange between concurrent cold decodes', async () => {
    const { key } = await serviceAccount();
    const { calls, fetcher } = standIn(200, { tokenPayloadExternal: rawVerdict() });
    const decode = playIntegrityDecoder({
      auth: { kind: 'service_account_key', key },
      packageName: PACKAGE,
      endpoints,
      fetcher,
      now: Date.now,
    });
    await Promise.all([decode(playIntegrityToken()), decode(playIntegrityToken())]);
    expect(calls.filter(call => call.url === endpoints.tokenUri)).toHaveLength(1);
  });

  it('takes over at once from an exchange whose owner stopped stamping its entry', async () => {
    const { key } = await serviceAccount();
    let now = NOW;
    let tokenCalls = 0;
    const hung = Promise.withResolvers<Response>();
    const fetcher: typeof fetch = async input => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === endpoints.tokenUri) {
        tokenCalls += 1;
        // The first exchange never answers, as for an owner whose request was cancelled.
        if (tokenCalls === 1) return hung.promise;
        return Response.json({ access_token: 'taken-over', expires_in: 3599 });
      }
      return Response.json({ tokenPayloadExternal: rawVerdict() });
    };
    const decode = playIntegrityDecoder({
      auth: { kind: 'service_account_key', key },
      packageName: PACKAGE,
      endpoints,
      fetcher,
      now: () => now,
    });
    const abandoned = decode(playIntegrityToken());
    await vi.waitFor(() => expect(tokenCalls).toBe(1));
    // A cancelled request's heartbeat stops: its last stamp is now a full stale bound old.
    now += 1_000;
    expect(await decode(playIntegrityToken())).toMatchObject({ status: 'decoded' });
    expect(tokenCalls).toBe(2);

    hung.resolve(Response.json({ access_token: 'late', expires_in: 3599 }));
    expect(await abandoned).toMatchObject({ status: 'decoded' });
    expect(tokenCalls).toBe(2);
  });

  it('fails retryably without overwriting a live owner and self-stops an abandoned heartbeat', async () => {
    const { key } = await serviceAccount();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let now = NOW;
      let tokenCalls = 0;
      const held = Promise.withResolvers<Response>();
      const fetcher: typeof fetch = async input => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url === endpoints.tokenUri) {
          tokenCalls += 1;
          return held.promise;
        }
        return Response.json({ tokenPayloadExternal: rawVerdict() });
      };
      const decode = playIntegrityDecoder({
        auth: { kind: 'service_account_key', key },
        packageName: PACKAGE,
        endpoints,
        fetcher,
        now: () => now,
      });
      const owner = decode(playIntegrityToken());
      await vi.waitFor(() => expect(tokenCalls).toBe(1));
      expect(vi.getTimerCount()).toBe(1);

      // Start a waiter while the owner is live, then keep the owner's heartbeat fresh up to
      // t = 3 500 ms before crossing the waiter's 4 000 ms deadline at t = 4 100 ms.
      const waiter = decode(playIntegrityToken());
      for (let step = 0; step < 7; step += 1) {
        now += 500;
        vi.advanceTimersByTime(250);
      }
      now += 600;
      await expect(waiter).resolves.toEqual({ status: 'unavailable', reason: 'credential' });
      expect(tokenCalls).toBe(1);

      // Past the owner's 4 s bound the heartbeat interval self-clears even while `held` is
      // still unsettled (cancelled-request premise), leaving zero leaked intervals.
      vi.advanceTimersByTime(250);
      expect(vi.getTimerCount()).toBe(0);

      held.resolve(Response.json({ access_token: 'live-owner', expires_in: 3599 }));
      await expect(owner).resolves.toMatchObject({ status: 'decoded' });
      expect(tokenCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a failed token exchange as a credential failure and keeps no entry', async () => {
    const { key } = await serviceAccount();
    const calls: string[] = [];
    const fetcher: typeof fetch = async input => {
      calls.push(input instanceof Request ? input.url : input.toString());
      return new Response('nope', { status: 500 });
    };
    const decode = playIntegrityDecoder({
      auth: { kind: 'service_account_key', key },
      packageName: PACKAGE,
      endpoints,
      fetcher,
      now: Date.now,
    });
    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'credential',
    });
    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'credential',
    });
    expect(calls).toEqual([endpoints.tokenUri, endpoints.tokenUri]);
  });

  it('decodes directly through the GCP federated_credentials binding without signing or sending Authorization', async () => {
    const bindingCalls: { url: string; headers: Headers; redirect?: string; body: string }[] = [];
    const fallbackFetcher = vi.fn<typeof fetch>();
    const decode = playIntegrityDecoder({
      auth: {
        kind: 'federated',
        binding: {
          fetch: async (input, init) => {
            bindingCalls.push({
              url: input instanceof Request ? input.url : input.toString(),
              headers: new Headers(init?.headers),
              redirect: init?.redirect,
              body: typeof init?.body === 'string' ? init.body : '',
            });
            return Response.json({ tokenPayloadExternal: rawVerdict() });
          },
        },
      },
      packageName: PACKAGE,
      endpoints,
      fetcher: fallbackFetcher,
      now: Date.now,
    });

    const token = playIntegrityToken();
    expect(await decode(token)).toMatchObject({ status: 'decoded' });
    expect(fallbackFetcher).not.toHaveBeenCalled();
    expect(bindingCalls).toHaveLength(1);
    expect(bindingCalls[0].url).toBe(`${endpoints.apiBase}/${PACKAGE}:decodeIntegrityToken`);
    expect(bindingCalls[0].headers.get('authorization')).toBeNull();
    expect(bindingCalls[0].headers.get('content-type')).toBe('application/json');
    expect(bindingCalls[0].redirect).toBe('manual');
    expect(JSON.parse(bindingCalls[0].body)).toEqual({ integrityToken: token });
  });

  it('maps federated 401/403 to credential, 429 to quota cooldown, and 3xx to upstream', async () => {
    let now = NOW;
    const statuses = [401, 403, 307, 429, 200];
    let idx = 0;
    const decode = playIntegrityDecoder({
      auth: {
        kind: 'federated',
        binding: {
          fetch: async () => {
            const status = statuses[idx++] ?? 200;
            if (status === 429) {
              return Response.json({}, { status: 429, headers: { 'Retry-After': '20' } });
            }
            if (status === 307) {
              return new Response(null, {
                status: 307,
                headers: { Location: 'https://evil.invalid' },
              });
            }
            if (status === 200) return Response.json({ tokenPayloadExternal: rawVerdict() });
            return Response.json({}, { status });
          },
        },
      },
      packageName: PACKAGE,
      endpoints,
      fetcher: vi.fn<typeof fetch>(),
      now: () => now,
    });

    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'credential',
    });
    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'credential',
    });
    expect(await decode(playIntegrityToken())).toEqual({
      status: 'unavailable',
      reason: 'upstream',
    });
    expect(await decode(playIntegrityToken())).toEqual({ status: 'unavailable', reason: 'quota' });
    now += 19_000;
    expect(await decode(playIntegrityToken())).toEqual({ status: 'unavailable', reason: 'quota' });
    expect(idx).toBe(4);
    now += 2_000;
    expect(await decode(playIntegrityToken())).toMatchObject({ status: 'decoded' });
    expect(idx).toBe(5);
  });

  it.each([
    ['gcp_exchange_denied: invalid_grant', 'credential'],
    ['gcp_impersonation_denied: permission denied', 'credential'],
    ['gcp_identity_provider_invalid: bad provider', 'credential'],
    ['gcp_unavailable: temporary failure', 'upstream'],
  ] as const)('classifies thrown federated binding error %s as %s', async (message, reason) => {
    const decode = playIntegrityDecoder({
      auth: {
        kind: 'federated',
        binding: {
          fetch: async () => {
            throw new Error(message);
          },
        },
      },
      packageName: PACKAGE,
      endpoints,
      fetcher: vi.fn<typeof fetch>(),
      now: Date.now,
    });
    expect(await decode(playIntegrityToken())).toEqual({ status: 'unavailable', reason });
  });
});
