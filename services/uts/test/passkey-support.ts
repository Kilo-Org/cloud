import { Buffer } from 'node:buffer';
import { encode } from 'cbor2';
import { rawToDerSignature } from '../scripts/attest-standins';
import { config } from './runtime/test-env';

const encoder = new TextEncoder();

type PasskeyCredential = {
  id: Uint8Array;
  userHandle: Uint8Array;
  privateKey: CryptoKey;
  hash: 'SHA-256' | 'SHA-384';
  publicKey: Uint8Array;
};

export async function passkeyCredential(
  namedCurve: 'P-256' | 'P-384' = 'P-256'
): Promise<PasskeyCredential> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve }, true, [
    'sign',
    'verify',
  ]);
  if (!('privateKey' in pair)) throw new Error('expected an ECDSA key pair');
  const exported = await crypto.subtle.exportKey('raw', pair.publicKey);
  if (!(exported instanceof ArrayBuffer)) throw new Error('expected binary key bytes');
  const raw = new Uint8Array(exported);
  const es384 = namedCurve === 'P-384';
  const yOffset = es384 ? 49 : 33;
  return {
    id: crypto.getRandomValues(new Uint8Array(32)),
    userHandle: crypto.getRandomValues(new Uint8Array(32)),
    privateKey: pair.privateKey,
    hash: es384 ? 'SHA-384' : 'SHA-256',
    publicKey: encode(
      new Map<number, unknown>([
        [1, 2],
        [3, es384 ? -35 : -7],
        [-1, es384 ? 2 : 1],
        [-2, raw.subarray(1, yOffset)],
        [-3, raw.subarray(yOffset)],
      ])
    ),
  };
}

/** User present and verified: the flags of a device-bound assertion. */
export const UP_UV = 0x05;
/** The backup-eligible (BE) and backup state (BS) flags (WebAuthn section 6.1). */
export const BE = 0x08;
export const BS = 0x10;

/**
 * A WebAuthn assertion signed with DER over authenticatorData || SHA-256(clientDataJSON).
 * Returns both the challenge body used by browser tests and the plain response used by native tests.
 */
export async function passkeyAssertion(
  options: {
    rpId?: string;
    origin?: string;
    flags?: number;
    credential?: PasskeyCredential;
  } = {}
) {
  const { rpId = config.relyingParty.rpId, origin = config.relyingParty.origins[0] } = options;
  const flags = options.flags ?? UP_UV;
  const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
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
  const credential = options.credential ?? (await passkeyCredential());
  const id = Buffer.from(credential.id).toString('base64url');
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: credential.hash },
      credential.privateKey,
      signed
    )
  );
  const handle = Buffer.from(credential.userHandle).toString('base64url');
  const response = {
    id,
    rawId: id,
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
    publicKey: credential.publicKey,
    userHandle: credential.userHandle,
    body: {
      ceremony: 'sign_in' as const,
      response,
    },
    response,
  };
}
