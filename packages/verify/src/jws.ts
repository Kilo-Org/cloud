import { ACCESS_TOKEN_ALGORITHMS } from '@kilocode/sts-contracts/service-names';
import { base64url } from 'jose';

/**
 * Compact JWS decoding for access tokens and signed feed heads. Each part is decoded once; the
 * caller checks the header, verifies the signature over the exact received bytes, and validates
 * the payload it got here, so nothing is decoded twice.
 */

/** One decoder and one encoder for the isolate: both are stateless after construction. */
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const TEXT_ENCODER = new TextEncoder();

type JwsHeader = Record<string, unknown>;

export type DecodedJws = {
  header: JwsHeader;
  /** The parsed payload JSON; any JSON value. */
  payload: unknown;
  /** `<header>.<payload>` as received: the bytes the signature covers. */
  signingInput: Uint8Array<ArrayBuffer>;
  signature: Uint8Array<ArrayBuffer>;
};

export type InspectedJws = {
  parts: string[];
  /** The parsed header, or null when it is not a JSON object; the payload alone still decodes. */
  header: JwsHeader | null;
  payload: unknown;
};

/** A JWS header: any JSON object. Anything else is not one. */
function parseHeader(text: string): JwsHeader | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return Object.fromEntries(Object.entries(parsed));
  } catch {
    return null;
  }
}

export function inspectJwsPayload(compact: string): InspectedJws | null {
  const parts = compact.split('.');
  const headerPart = parts[0];
  const payloadPart = parts[1];
  if (parts.length !== 3 || headerPart === undefined || payloadPart === undefined) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(TEXT_DECODER.decode(base64url.decode(payloadPart)));
  } catch {
    return null;
  }
  let header: JwsHeader | null = null;
  try {
    header = parseHeader(TEXT_DECODER.decode(base64url.decode(headerPart)));
  } catch {
    // A header that does not decode is no header; a later verification fails on it.
  }
  return { parts, header, payload };
}

/** Decodes a compact JWS, reusing its header and payload if it was already inspected. */
export function decodeJws(source: string | InspectedJws): DecodedJws | null {
  const inspected = typeof source === 'string' ? null : source;
  const parts = typeof source === 'string' ? source.split('.') : source.parts;
  if (parts.length !== 3) return null;
  const [headerPart = '', payloadPart = '', signaturePart = ''] = parts;
  try {
    const header =
      inspected === null
        ? parseHeader(TEXT_DECODER.decode(base64url.decode(headerPart)))
        : inspected.header;
    if (header === null) return null;
    const signingText = `${headerPart}.${payloadPart}`;
    const asciiInput = new Uint8Array(new ArrayBuffer(signingText.length));
    const encoded = TEXT_ENCODER.encodeInto(signingText, asciiInput);
    const signingInput: Uint8Array<ArrayBuffer> =
      encoded.read === signingText.length
        ? asciiInput.subarray(0, encoded.written)
        : new Uint8Array(TEXT_ENCODER.encode(signingText));
    return {
      header,
      payload:
        inspected === null
          ? JSON.parse(TEXT_DECODER.decode(base64url.decode(payloadPart)))
          : inspected.payload,
      signingInput,
      signature: new Uint8Array(base64url.decode(signaturePart)),
    };
  } catch {
    return null;
  }
}

/**
 * Whether the header names a JWS extension. `crit` (RFC 7515 4.1.11) and `b64` (RFC 7797) change
 * how a JWS is processed; no Kilo issuer uses them, so a header with either is refused.
 */
export function hasJwsExtension(header: Record<string, unknown>): boolean {
  return Object.hasOwn(header, 'crit') || Object.hasOwn(header, 'b64');
}

/** Each allowlisted JWS `alg` bound to its own WebCrypto algorithm; a new entry must be mapped here. */
const ACCESS_TOKEN_ALGORITHM_NAMES: Record<(typeof ACCESS_TOKEN_ALGORITHMS)[number], string> = {
  EdDSA: 'Ed25519',
  'ML-DSA-87': 'ML-DSA-87',
};

/** Bind the protected algorithm to the imported key before verifying the signed bytes. */
export async function verifySignature(key: CryptoKey, jws: DecodedJws): Promise<boolean> {
  try {
    const { alg } = jws.header;
    if (typeof alg !== 'string' || !(ACCESS_TOKEN_ALGORITHMS as readonly string[]).includes(alg)) {
      return false;
    }
    const algorithm =
      ACCESS_TOKEN_ALGORITHM_NAMES[alg as keyof typeof ACCESS_TOKEN_ALGORITHM_NAMES];
    if (key.algorithm.name !== algorithm) return false;
    return await crypto.subtle.verify(algorithm, key, jws.signature, jws.signingInput);
  } catch {
    return false;
  }
}
