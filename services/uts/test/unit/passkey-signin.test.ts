import { Buffer } from 'node:buffer';
import { encode } from 'cbor2';
import { describe, expect, it } from 'vitest';
import { rawToDerSignature } from '../../scripts/attest-standins';
import { lastMethodCookie } from '../../src/signin/last-method';
import { handlePasskeyVerify } from '../../src/signin/passkey/ceremonies';
import { fakeSignIn, pageJson } from '../runtime/signin-support';
import { config } from '../runtime/test-env';

/**
 * A passkey sign-in against a real P-256 assertion: the real verification library checks the
 * signature, and the fake store answers with the credential this test generates, so the success
 * path runs as it does in production. It proves a successful sign-in sets the session cookie and
 * names the method for the page's "Last used" badge (src/signin/passkey/ceremonies.ts).
 */
const encoder = new TextEncoder();

/** A COSE `EC2` public key (RFC 9053) for the ES256 signature WebAuthn uses. */
function coseKey(x: Uint8Array, y: Uint8Array): Uint8Array {
  return encode(
    new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, x],
      [-3, y],
    ])
  );
}

async function assertionOf() {
  const { rpId, origins } = config.relyingParty;
  const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const userHandle = crypto.getRandomValues(new Uint8Array(32));
  const clientData = encoder.encode(
    JSON.stringify({ type: 'webauthn.get', challenge, origin: origins[0], crossOrigin: false })
  );
  const authenticatorData = Buffer.concat([
    Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(rpId))),
    // User present and verified, with a sign count of 1.
    Buffer.from([0x05, 0, 0, 0, 1]),
  ]);
  const signed = Buffer.concat([
    authenticatorData,
    Buffer.from(await crypto.subtle.digest('SHA-256', clientData)),
  ]);
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  if (!('privateKey' in pair)) throw new Error('expected an ECDSA key pair');
  const exported = await crypto.subtle.exportKey('raw', pair.publicKey);
  if (!(exported instanceof ArrayBuffer)) throw new Error('expected binary key bytes');
  const raw = new Uint8Array(exported);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, signed)
  );
  const handle = Buffer.from(userHandle).toString('base64url');
  return {
    publicKey: coseKey(raw.subarray(1, 33), raw.subarray(33)),
    userHandle,
    body: {
      ceremony: 'sign_in' as const,
      response: {
        id: 'credential',
        rawId: 'credential',
        type: 'public-key' as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON: Buffer.from(clientData).toString('base64url'),
          authenticatorData: authenticatorData.toString('base64url'),
          signature: Buffer.from(rawToDerSignature(signature)).toString('base64url'),
          userHandle: handle,
        },
      },
    },
  };
}

describe('passkey sign-in', () => {
  it('sets the session and the last-used cookie on a verified assertion', async () => {
    const assertion = await assertionOf();
    const store = fakeSignIn({
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: crypto.randomUUID(),
        accountId: 'account-1',
        publicKey: assertion.publicKey,
        signCount: 0n,
        userHandle: assertion.userHandle,
        transports: [],
      }),
      completeSignIn: async () => ({
        outcome: 'signed_in',
        session: {
          sessionId: crypto.randomUUID(),
          accountId: 'account-1',
          authTime: new Date(),
          amr: ['passkey'],
        },
      }),
    });
    const response = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', assertion.body),
      store.deps
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: 'signed_in' });
    const cookies = (response.headers.get('Set-Cookie') ?? '').split(/,\s*(?=__Host-)/);
    expect(cookies).toContain(lastMethodCookie('passkey'));
    expect(cookies.some(cookie => cookie.startsWith('__Host-uts_session='))).toBe(true);
    expect(store.calls.map(call => call.method)).toEqual(['readAssertion', 'completeSignIn']);
  });
});
