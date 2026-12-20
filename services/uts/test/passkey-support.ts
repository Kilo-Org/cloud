import { Buffer } from 'node:buffer';
import { encode } from 'cbor2';
import { rawToDerSignature } from '../scripts/attest-standins';
import { config } from './runtime/test-env';

const encoder = new TextEncoder();

/** A COSE `EC2` public key (RFC 9053) for the ES256 signature WebAuthn uses. */
export function coseKey(x: Uint8Array, y: Uint8Array): Uint8Array {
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

/** User present and verified: the flags of a device-bound assertion. */
export const UP_UV = 0x05;
/** The backup-eligible (BE) and backup state (BS) flags (WebAuthn section 6.1). */
export const BE = 0x08;
export const BS = 0x10;

/**
 * A P-256 ES256 WebAuthn assertion signed with DER over authenticatorData || SHA-256(clientDataJSON).
 * Returns both the challenge body used by browser tests and the plain response used by native tests.
 */
export async function passkeyAssertion(
  options: { rpId?: string; origin?: string; flags?: number } = {}
) {
  const { rpId = config.relyingParty.rpId, origin = config.relyingParty.origins[0] } = options;
  const flags = options.flags ?? UP_UV;
  const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const userHandle = crypto.getRandomValues(new Uint8Array(32));
  const clientData = encoder.encode(
    JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false })
  );
  const authenticatorData = Buffer.concat([
    Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(rpId))),
    // The flags (user present and verified by default), with a sign count of 1.
    Buffer.from([flags, 0, 0, 0, 1]),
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
  const response = {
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
  };
  return {
    publicKey: coseKey(raw.subarray(1, 33), raw.subarray(33)),
    userHandle,
    body: {
      ceremony: 'sign_in' as const,
      response,
    },
    response,
  };
}
