import { OIDC_BACKCHANNEL_LOGOUT_EVENT, UTS_LOGOUT_TOKEN_JWT_TYPE } from '@kilocode/uts-contracts';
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
        fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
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
            clientId: CLIENT_ID,
          }),
        ],
      ]);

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
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = typeof init?.body === 'string' ? init.body : '';
      posted.push({
        url,
        method: init?.method,
        redirect: init?.redirect,
        body,
      });
      return new Response(null, { status: 200 });
    }) as typeof fetch;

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
      fetchImpl: (async () => {
        events.push('fetch');
        return new Response(null, { status: 200 });
      }) as typeof fetch,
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
      fetchImpl: (async () => new Response(null, { status: 503 })) as typeof fetch,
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
      fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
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
