import {
  KILO_API_AUDIENCE,
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  type TokenResponse,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_ATTESTATION_REFUSAL_HEADER,
} from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MobileUtsError } from './uts-error';
import {
  exchangeHomeWidgetGrant,
  readScopedTokens,
  requestUtsTicket,
  requestUtsTokens,
} from './uts-protocol';

const mocks = vi.hoisted(() => ({
  issuer: '',
  fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
  dpopProof: vi.fn((_key: string, _url: string, nonce?: string) => `proof.${nonce ?? ''}`),
  appUtsTokenProof: vi.fn((_key: string, _environment: string, nonce?: string) =>
    Promise.resolve(`native.${nonce ?? ''}`)
  ),
  appUtsTicketProof: vi.fn((_key: string, _environment: string, nonce?: string) =>
    Promise.resolve(`native-ticket.${nonce ?? ''}`)
  ),
}));

vi.mock('expo/fetch', () => ({ fetch: mocks.fetch }));
vi.mock('./uts-config', () => ({
  mobileUtsConfig: () => ({ environment: 'development', issuer: mocks.issuer }),
}));
vi.mock('./uts-dpop', () => ({ dpopProof: mocks.dpopProof }));
vi.mock('./uts-widget-key', () => ({
  appUtsTicketProof: mocks.appUtsTicketProof,
  appUtsTokenProof: mocks.appUtsTokenProof,
}));

const JS_KEY = 'a'.repeat(64);
const NATIVE_KEY = 'native:development:0b6f3c2e-8d4a-4f1b-9c7e-2a5d6e8f0b1c';
const issued: TokenResponse['issued_tokens'][number] = {
  access_token: 'access-token',
  audience: KILO_API_AUDIENCE,
  expires_in: 600,
  scope: KILO_API_PROFILE_READ_SCOPE,
  token_type: 'Bearer',
};
const tokens: TokenResponse = {
  access_token: issued.access_token,
  expires_in: 600,
  issued_tokens: [issued],
  scope: issued.scope,
  token_type: 'Bearer',
};

const refreshForm = () =>
  new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'refresh-grant' });
const nonceChallenge = (fresh: string) =>
  Response.json({ error: 'use_dpop_nonce' }, { status: 400, headers: { 'DPoP-Nonce': fresh } });
/** The server nonce each request's proof carried, in request order. */
const provedNonces = () => mocks.dpopProof.mock.calls.map(call => call[2]);
/** The server nonce each native widget key proof carried, in request order. */
const nativeProvedNonces = () => mocks.appUtsTokenProof.mock.calls.map(call => call[2]);

beforeEach(() => {
  // An issuer of its own, so the nonce one test leaves behind never reaches another.
  mocks.issuer = `https://${crypto.randomUUID()}.uts.example.test`;
  mocks.fetch.mockReset();
  mocks.dpopProof.mockClear();
  mocks.appUtsTokenProof.mockClear();
  mocks.appUtsTicketProof.mockClear();
});

describe('requestUtsTicket', () => {
  const ticket = {
    ticket: 'one-time-ticket',
    expires_in: 60,
    purpose: 'terminal',
    audience: 'cloud-agent-terminal',
  };
  const ticketForm = () =>
    new URLSearchParams({
      refresh_token: 'refresh-grant',
      purpose: 'terminal',
      resource: 'urn:kilo:service:cloud-agent-terminal',
      resource_id: 'terminal:session-1:pty_1',
    });

  it('posts the form to the tickets endpoint with a proof for that URL, answering a nonce refusal once', async () => {
    mocks.fetch
      .mockResolvedValueOnce(nonceChallenge('nonce-1'))
      .mockResolvedValueOnce(Response.json(ticket));

    await expect(requestUtsTicket(JS_KEY, ticketForm())).resolves.toStrictEqual(ticket);

    expect(mocks.fetch.mock.calls.map(call => call[0])).toStrictEqual([
      `${mocks.issuer}/tickets`,
      `${mocks.issuer}/tickets`,
    ]);
    expect(mocks.dpopProof.mock.calls).toStrictEqual([
      [JS_KEY, `${mocks.issuer}/tickets`, undefined],
      [JS_KEY, `${mocks.issuer}/tickets`, 'nonce-1'],
    ]);
    const sent = ticketForm();
    sent.set('client_id', 'kilo-mobile');
    expect(mocks.fetch.mock.calls[1]?.[1].body).toBe(sent.toString());
    expect(mocks.fetch.mock.calls[1]?.[1].headers).toMatchObject({ DPoP: 'proof.nonce-1' });
  });

  it('proves a device-bound grant with the native ticket signer, never the token signer', async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json(ticket));

    await requestUtsTicket(NATIVE_KEY, ticketForm());

    expect(mocks.appUtsTicketProof).toHaveBeenCalledWith(NATIVE_KEY, 'development', undefined);
    expect(mocks.appUtsTokenProof).not.toHaveBeenCalled();
    expect(mocks.dpopProof).not.toHaveBeenCalled();
    expect(mocks.fetch.mock.calls[0]?.[1].headers).toMatchObject({ DPoP: 'native-ticket.' });
  });

  it.each(['access_denied', 'invalid_target', 'invalid_grant'])(
    'rejects a %s refusal with its code',
    async code => {
      mocks.fetch.mockResolvedValueOnce(Response.json({ error: code }, { status: 400 }));

      await expect(requestUtsTicket(JS_KEY, ticketForm())).rejects.toMatchObject({ code });
    }
  );

  it('rejects an OK answer that is not a ticket as an invalid_response', async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ ...ticket, extra: true }));
    const request = requestUtsTicket(JS_KEY, ticketForm());

    await expect(request).rejects.toBeInstanceOf(MobileUtsError);
    await expect(request).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

it('answers a use_dpop_nonce refusal once with its nonce and proves the next request with the latest one', async () => {
  mocks.fetch
    .mockResolvedValueOnce(nonceChallenge('nonce-1'))
    .mockImplementation(() =>
      Promise.resolve(Response.json(tokens, { headers: { 'DPoP-Nonce': 'nonce-2' } }))
    );

  await expect(requestUtsTokens(JS_KEY, refreshForm())).resolves.toMatchObject(tokens);
  expect(mocks.fetch.mock.calls[1]?.[1].headers).toMatchObject({ DPoP: 'proof.nonce-1' });
  await requestUtsTokens(JS_KEY, refreshForm());

  expect(provedNonces()).toStrictEqual([undefined, 'nonce-1', 'nonce-2']);
});

it('stops after one retry when the issuer refuses the fresh nonce too', async () => {
  mocks.fetch
    .mockResolvedValueOnce(nonceChallenge('nonce-1'))
    .mockResolvedValueOnce(nonceChallenge('nonce-2'));

  await expect(requestUtsTokens(JS_KEY, refreshForm())).rejects.toMatchObject({
    code: 'use_dpop_nonce',
  });

  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(provedNonces()).toStrictEqual([undefined, 'nonce-1']);
});

it.each([
  ['an empty body', ''],
  ['a non-JSON HTML gateway page', '<html><body>502 Bad Gateway</body></html>'],
])('rejects a non-OK response with %s as a server_error', async (_label, body) => {
  mocks.fetch.mockResolvedValueOnce(new Response(body, { status: 502 }));
  const request = requestUtsTokens(JS_KEY, refreshForm());

  await expect(request).rejects.toBeInstanceOf(MobileUtsError);
  await expect(request).rejects.toMatchObject({ code: 'server_error' });
});

it.each([
  ['an empty body', ''],
  ['a non-JSON body', '<html><body>Unexpected page</body></html>'],
])('rejects an OK response with %s as an invalid_response', async (_label, body) => {
  mocks.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }));
  const request = requestUtsTokens(JS_KEY, refreshForm());

  await expect(request).rejects.toBeInstanceOf(MobileUtsError);
  await expect(request).rejects.toMatchObject({ code: 'invalid_response' });
});

it('rejects an OK response with an invalid token schema as invalid_response', async () => {
  mocks.fetch.mockResolvedValueOnce(Response.json({ ...tokens, expires_in: 'soon' }));
  const request = requestUtsTokens(JS_KEY, refreshForm());

  await expect(request).rejects.toBeInstanceOf(MobileUtsError);
  await expect(request).rejects.toMatchObject({ code: 'invalid_response' });
});

it.each([
  ['a non-base64 segment', 'header.!!!.signature'],
  ['a non-JSON segment', 'header.bm90LWpzb24.signature'],
  ['a non-claims JSON segment', 'header.e30.signature'],
])('rejects an access token with %s as an invalid_response', (_label, accessToken) => {
  const response: TokenResponse = {
    ...tokens,
    issued_tokens: [{ ...issued, access_token: accessToken }],
  };
  let thrown: unknown = undefined;
  try {
    readScopedTokens(response, [issued.scope]);
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBeInstanceOf(MobileUtsError);
  expect(thrown).toMatchObject({ code: 'invalid_response' });
});

it('answers a use_dpop_nonce refusal once with a fresh native widget key proof naming its nonce', async () => {
  mocks.fetch
    .mockResolvedValueOnce(nonceChallenge('nonce-1'))
    .mockImplementation(() =>
      Promise.resolve(Response.json(tokens, { headers: { 'DPoP-Nonce': 'nonce-2' } }))
    );

  await expect(requestUtsTokens(NATIVE_KEY, refreshForm())).resolves.toMatchObject(tokens);
  expect(mocks.fetch.mock.calls[1]?.[1].headers).toMatchObject({ DPoP: 'native.nonce-1' });
  await requestUtsTokens(NATIVE_KEY, refreshForm());

  expect(nativeProvedNonces()).toStrictEqual([undefined, 'nonce-1', 'nonce-2']);
  expect(mocks.appUtsTokenProof).toHaveBeenCalledWith(NATIVE_KEY, 'development', 'nonce-1');
  expect(mocks.dpopProof).not.toHaveBeenCalled();
});

it('stops after one native widget key retry when the issuer refuses the fresh nonce too', async () => {
  mocks.fetch
    .mockResolvedValueOnce(nonceChallenge('nonce-1'))
    .mockResolvedValueOnce(nonceChallenge('nonce-2'));

  await expect(requestUtsTokens(NATIVE_KEY, refreshForm())).rejects.toMatchObject({
    code: 'use_dpop_nonce',
  });

  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(nativeProvedNonces()).toStrictEqual([undefined, 'nonce-1']);
});

it('maps 400 invalid_grant with X-Kilo-Attestation-Refused to device_attestation_refused without reclassifying ordinary invalid_grant', async () => {
  mocks.fetch.mockResolvedValueOnce(
    Response.json(
      { error: 'invalid_grant', error_description: 'the device attestation was refused' },
      { status: 400, headers: { [UTS_ATTESTATION_REFUSAL_HEADER]: '1' } }
    )
  );
  await expect(requestUtsTokens(JS_KEY, refreshForm())).rejects.toMatchObject({
    code: 'device_attestation_refused',
  });

  mocks.fetch.mockResolvedValueOnce(
    Response.json(
      { error: 'invalid_grant', error_description: 'the grant is invalid, expired or revoked' },
      { status: 400 }
    )
  );
  await expect(requestUtsTokens(JS_KEY, refreshForm())).rejects.toMatchObject({
    code: 'invalid_grant',
  });
});

describe('exchangeHomeWidgetGrant', () => {
  const userId = 'user-1';
  const widgetSid = '00000000-0000-4000-8000-000000000001';
  const payload = (claims: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(claims)).toString('base64url');
  const widgetToken = (grantExpiresInSeconds = 3600) => {
    const now = Math.floor(Date.now() / 1000);
    return `header.${payload({
      iss: mocks.issuer,
      sub: userId,
      aud: KILO_API_AUDIENCE,
      client_id: KILO_MOBILE_CLIENT_ID,
      iat: now - 10,
      exp: now + 300,
      jti: '00000000-0000-4000-8000-000000000002',
      scope: KILO_API_HOME_WIDGET_SCOPE,
      sid: widgetSid,
      grant_exp: now + grantExpiresInSeconds,
      grant_rev: 1,
      env: 'development',
    })}.signature`;
  };
  const widgetResponse = (refreshToken: string, grantExpiresInSeconds = 3600) => {
    const accessToken = widgetToken(grantExpiresInSeconds);
    return {
      access_token: accessToken,
      issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      token_type: 'Bearer',
      expires_in: 600,
      scope: KILO_API_HOME_WIDGET_SCOPE,
      issued_tokens: [
        {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 600,
          audience: KILO_API_AUDIENCE,
          scope: KILO_API_HOME_WIDGET_SCOPE,
        },
      ],
      refresh_token: refreshToken,
      refresh_token_expires_in: 3600,
    };
  };
  const grantIdSegment = Buffer.from(widgetSid.replaceAll('-', ''), 'hex').toString('base64url');
  const canonicalRefresh = `kilo_rt_${grantIdSegment}${'A'.repeat(43)}`;
  const exchange = (refreshToken: string, grantExpiresInSeconds = 3600) => {
    mocks.fetch.mockResolvedValueOnce(
      Response.json(widgetResponse(refreshToken, grantExpiresInSeconds))
    );
    return exchangeHomeWidgetGrant({
      key: NATIVE_KEY,
      parentRefresh: `kilo_rt_${'C'.repeat(65)}`,
      parentGrantId: '00000000-0000-4000-8000-000000000003',
      userId,
      organizationId: null,
    });
  };

  it('accepts a canonical widget grant refresh token', async () => {
    await expect(exchange(canonicalRefresh)).resolves.toMatchObject({
      refreshToken: canonicalRefresh,
      grantId: widgetSid,
      userId,
    });
  });

  it.each([
    ['strictly inside the replacement margin', 7 * 86_400 - 1, true],
    ['at the replacement margin boundary', 7 * 86_400, false],
  ])('marks refreshLimited when the grant expiry is %s', async (_label, expiresIn, expected) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_700_000_000_000);
      await expect(exchange(canonicalRefresh, expiresIn)).resolves.toMatchObject({
        refreshLimited: expected,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a short prefix-valid token', 'kilo_rt_malformed'],
    [
      'a non-canonical grant ID segment',
      `kilo_rt_${grantIdSegment.slice(0, -1)}R${'A'.repeat(43)}`,
    ],
    ['a non-canonical secret segment', `kilo_rt_${grantIdSegment}${'A'.repeat(42)}B`],
  ])('rejects %s as invalid_response', async (_label, refreshToken) => {
    const request = exchange(refreshToken);

    await expect(request).rejects.toBeInstanceOf(MobileUtsError);
    await expect(request).rejects.toMatchObject({ code: 'invalid_response' });
  });
});
