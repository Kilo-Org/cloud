import { KILO_API_AUDIENCE, KILO_API_PROFILE_READ_SCOPE } from '@kilocode/uts-contracts';
import { beforeEach, expect, it, vi } from 'vitest';

import { requestUtsTokens } from './uts-protocol';

const mocks = vi.hoisted(() => ({
  issuer: '',
  fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
  dpopProof: vi.fn((_key: string, _url: string, nonce?: string) => `proof.${nonce ?? ''}`),
}));

vi.mock('expo/fetch', () => ({ fetch: mocks.fetch }));
vi.mock('./uts-config', () => ({
  mobileUtsConfig: () => ({ environment: 'development', issuer: mocks.issuer }),
}));
vi.mock('./uts-dpop', () => ({ dpopProof: mocks.dpopProof }));

const JS_KEY = 'a'.repeat(64);
const issued = {
  access_token: 'access-token',
  audience: KILO_API_AUDIENCE,
  expires_in: 600,
  scope: KILO_API_PROFILE_READ_SCOPE,
  token_type: 'Bearer',
};
const tokens = {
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
const provedNonces = () => mocks.dpopProof.mock.calls.map(([, , serverNonce]) => serverNonce);

beforeEach(() => {
  // An issuer of its own, so the nonce one test leaves behind never reaches another.
  mocks.issuer = `https://${crypto.randomUUID()}.uts.example.test`;
  mocks.fetch.mockReset();
  mocks.dpopProof.mockClear();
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
