import { KILO_EXTENSION_RELEASE_REDIRECT_URIS, encodeBase64Url } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { authorizationCode, authorize, generateDeviceKey } from './uts-auth-wire';

const issuer = 'http://localhost:8800';
const state = 'local-state';
const code = 'A'.repeat(43);
const chrome = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/kilo-account';
const firefox =
  'https://0123456789abcdef0123456789abcdef01234567.extensions.allizom.org/kilo-account';
const params = new URLSearchParams({ code, iss: issuer, state });

function matchingCallback({ url }: { url: string; interactive: boolean }): Promise<string> {
  const authorization = new URL(url);
  const returned = new URL(chrome);
  returned.searchParams.set('state', String(authorization.searchParams.get('state')));
  returned.searchParams.set('iss', issuer);
  returned.searchParams.set('code', code);
  return Promise.resolve(returned.href);
}

describe('authorization response', () => {
  it('accepts a correlated Chrome callback', () => {
    expect(authorizationCode(`${chrome}?${params}`, chrome, state)).toBe(code);
  });

  it('accepts a correlated Firefox callback', () => {
    expect(authorizationCode(`${firefox}?${params}`, firefox, state)).toBe(code);
  });

  it('refuses wrong destinations, altered correlation and duplicate or ambiguous fields', () => {
    for (const callback of [
      `${chrome}/?${params}`,
      `${chrome}?${params}#`,
      `${chrome}?${params}&state=${state}`,
      `${chrome}?${params}&iss=${issuer}`,
      `${chrome}?${params}&code=${code}`,
      `${chrome}?${params}&error=access_denied`,
      `${chrome}?${new URLSearchParams({ code, iss: issuer, state: 'other' })}`,
      `${chrome}?${new URLSearchParams({ code, iss: 'https://wrong.example', state })}`,
      `${chrome}?${new URLSearchParams({ code, state })}`,
      `https://foreign.example/kilo-account?${params}`,
    ]) {
      expect(() => authorizationCode(callback, chrome, state)).toThrow('callback');
    }
  });

  it('acknowledges only a correlated denial', () => {
    const denial = new URLSearchParams({ error: 'access_denied', iss: issuer, state });
    expect(() => authorizationCode(`${chrome}?${denial}`, chrome, state)).toThrow('denied');
    expect(() => authorizationCode(`${chrome}?${denial}`, chrome, 'different')).toThrow('callback');
  });
});

describe('browser authorization', () => {
  it('holds a nonextractable private key', async () => {
    const keys = await generateDeviceKey();
    expect(keys.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('jwk', keys.privateKey)).rejects.toThrow(/extractable/u);
  });

  it('launches S256 authorization bound to an extension-only key and one resource', async () => {
    const keys = await generateDeviceKey();
    const launchWebAuthFlow = vi.fn(matchingCallback);
    const result = await authorize(
      { getRedirectURL: () => chrome, launchWebAuthFlow },
      keys,
      new AbortController().signal
    );
    const sent = new URL(String(launchWebAuthFlow.mock.calls[0]?.[0].url));
    const challenge = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(result.code_verifier)
    );
    const nonceMatcher: unknown = expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u);
    expect(launchWebAuthFlow).toHaveBeenCalledWith({ interactive: true, url: sent.href });
    expect(`${sent.origin}${sent.pathname}`).toBe(`${issuer}/authorize`);
    expect(Object.fromEntries(sent.searchParams)).toStrictEqual({
      client_id: 'kilo-extension',
      code_challenge: encodeBase64Url(new Uint8Array(challenge)),
      code_challenge_method: 'S256',
      dpop_jkt: nonceMatcher,
      redirect_uri: chrome,
      resource: 'http://localhost:3000',
      response_type: 'code',
      scope: 'kilo-api:profile.read',
      state: nonceMatcher,
    });
    expect(sent.searchParams.get('state')).not.toBe(result.code_verifier);
    expect(result).toMatchObject({ code, redirect_uri: chrome });
  });

  it('reports browser cancellation', async () => {
    const keys = await generateDeviceKey();
    const launchWebAuthFlow = vi
      .fn<() => Promise<string>>()
      .mockRejectedValue(new Error('cancelled'));
    await expect(
      authorize(
        { getRedirectURL: () => chrome, launchWebAuthFlow },
        keys,
        new AbortController().signal
      )
    ).rejects.toMatchObject({ reason: 'browser' });
  });

  it('refuses the released artifact identity on the local stack', async () => {
    const keys = await generateDeviceKey();
    await Promise.all(
      KILO_EXTENSION_RELEASE_REDIRECT_URIS.map(async release => {
        const launchWebAuthFlow = vi.fn(matchingCallback);
        await expect(
          authorize(
            { getRedirectURL: () => release, launchWebAuthFlow },
            keys,
            new AbortController().signal
          )
        ).rejects.toMatchObject({ reason: 'callback' });
        expect(launchWebAuthFlow).not.toHaveBeenCalled();
      })
    );
  });

  it('does not launch a browser window for an abandoned sign-in', async () => {
    const keys = await generateDeviceKey();
    const launchWebAuthFlow = vi.fn<() => Promise<string>>();
    const flow = authorize(
      { getRedirectURL: () => chrome, launchWebAuthFlow },
      keys,
      AbortSignal.abort()
    );
    await expect(flow).rejects.toMatchObject({ name: 'AbortError' });
    expect(launchWebAuthFlow).not.toHaveBeenCalled();
  });
});
