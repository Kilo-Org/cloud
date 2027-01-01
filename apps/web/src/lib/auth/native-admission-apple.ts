import 'server-only';
import { createHash, createPublicKey, createVerify, X509Certificate } from 'node:crypto';
import { decode as decodeCbor, decodeSequence, getEncoded } from 'cbor2';
import { AsnParser } from '@peculiar/asn1-schema';
import { BasicConstraints, Certificate, id_ce_basicConstraints } from '@peculiar/asn1-x509';
import * as asn1js from 'asn1js';
import { APPLE_APP_BUNDLE_ID, APPLE_TEAM_ID } from '@kilocode/web-shared/lib/config.server';
import { resolveAppleAppBundleId } from '@kilocode/web-shared/lib/constants';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  APPLE_APP_ATTEST_AAGUIDS,
  APPLE_APP_ATTEST_BUNDLE_VERSION_KEY,
  APPLE_APP_ATTEST_NONCE_OID,
  APPLE_APP_ATTEST_ROOT,
  APPLE_APP_ATTEST_ROOT_SHA256,
  APPLE_APP_ATTEST_VALIDATION_CATEGORY_KEY,
} from '@kilocode/uts-contracts';

/**
 * A development attestation is admitted only on an explicitly isolated
 * deployment: never in production, and only with the operator opt-in set.
 */
function developmentAttestationAllowed(): boolean {
  const production =
    process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';
  return !production && getEnvVariable('NATIVE_APPLE_APP_ATTEST_ALLOW_DEVELOPMENT') === 'true';
}

/**
 * Apple App Attest attestation verifier.
 *
 * Verifies attestation objects (key registration) and assertions (per-request
 * authentication) produced by the DeviceCheck App Attest service.
 *
 * https://developer.apple.com/documentation/devicecheck/validating-apps-that-connect-to-your-server
 *
 * CBOR, X.509, and ASN.1 decoding are delegated to `cbor2`, `@peculiar/asn1-x509`,
 * and `asn1js`. Only the App Attest rules live here.
 *
 * Every refusal this verifier returns is counted by the admission layer
 * (`countAdmissionCondition('apple_attestation_failed:<error>')`), so this
 * module reports nothing itself: a refusal carries no per-request event and no
 * client-supplied detail such as a certificate fingerprint or nonce prefix.
 * Provider and infrastructure faults are reported where they are thrown.
 */

/**
 * Decode CBOR into a Map. `preferMap` keeps string-keyed maps as Maps, matching
 * the integer-keyed COSE maps, so one accessor shape covers both. `decode`
 * throws on truncated input and on trailing bytes, so every malformed payload
 * fails closed.
 */
function decodeCborMap(buf: Buffer): Map<unknown, unknown> | null {
  try {
    const value: unknown = decodeCbor(buf, { preferMap: true, rejectDuplicateKeys: true });
    return value instanceof Map ? (value as Map<unknown, unknown>) : null;
  } catch {
    return null;
  }
}

/** CBOR byte strings decode to Uint8Array; normalize to Buffer without copying. */
function asBuffer(value: unknown): Buffer | null {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.length);
  return null;
}

/**
 * Validate the `extensions` map Apple appends after the COSE key. Only the
 * documented value shapes are enforced; other keys are ignored because the
 * nonce covers these bytes and a future Apple key must not refuse attestations
 * from that iOS version.
 */
function isAppleExtensionsMap(value: unknown): boolean {
  if (!(value instanceof Map)) return false;
  for (const [key, entry] of value) {
    if (typeof key !== 'string') return false;
    if (key === APPLE_APP_ATTEST_BUNDLE_VERSION_KEY) {
      if (typeof entry !== 'string') return false;
    } else if (key === APPLE_APP_ATTEST_VALIDATION_CATEGORY_KEY) {
      // Apple emits a four-byte byte string; the guide describes a UInt32.
      const bytes = asBuffer(entry);
      const isFourByteString = bytes !== null && bytes.length === 4;
      const isUint32 =
        typeof entry === 'number' && Number.isInteger(entry) && entry >= 0 && entry <= 0xffffffff;
      if (!isFourByteString && !isUint32) return false;
    }
  }
  return true;
}

/**
 * Parse the authenticator-data tail: one COSE key, then Apple's optional
 * `extensions` map, with every byte accounted for. Older attestations end at
 * the key and must keep parsing. Returns null for any other shape.
 *
 * https://developer.apple.com/documentation/devicecheck/attestation-object-validation-guide
 */
export function parseAppleAttestAuthDataTail(tail: Buffer): Map<unknown, unknown> | null {
  let items: unknown[];
  try {
    items = [
      ...decodeSequence(tail, {
        preferMap: true,
        saveOriginal: true,
        rejectDuplicateKeys: true,
      }),
    ];
  } catch {
    return null;
  }
  if (items.length < 1 || items.length > 2) return null;

  // Item encodings must cover the input exactly, so padding and extra items
  // cannot slip past.
  let covered = 0;
  for (const item of items) {
    const encoded = getEncoded(item);
    if (!encoded) return null;
    covered += encoded.length;
  }
  if (covered !== tail.length) return null;

  const [coseKey, extensions] = items;
  if (!(coseKey instanceof Map)) return null;
  if (extensions !== undefined && !isAppleExtensionsMap(extensions)) return null;
  return coseKey;
}

// Parse the pinned root once. Fail loudly if the embedded root drifts from the
// pinned fingerprint, otherwise a corrupted pin silently rejects all
// attestations.
const APPLE_APP_ATTEST_ROOT_CERT = (() => {
  const cert = new X509Certificate(APPLE_APP_ATTEST_ROOT);
  const fingerprint = createHash('sha256').update(cert.raw).digest('hex');
  if (fingerprint !== APPLE_APP_ATTEST_ROOT_SHA256) {
    throw new Error('Embedded Apple App Attest root CA fingerprint mismatch');
  }
  return cert;
})();

const APPLE_APP_ATTEST_ROOT_PARSED = AsnParser.parse(APPLE_APP_ATTEST_ROOT, Certificate);

const EC_PUBLIC_KEY_OID = '1.2.840.10045.2.1';
const P256_NAMED_CURVE_DER = Buffer.from([
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
]);

function certificateValidAt(certificate: Certificate, now: Date): boolean {
  const { notBefore, notAfter } = certificate.tbsCertificate.validity;
  return (
    notBefore.getTime().getTime() <= now.getTime() && now.getTime() <= notAfter.getTime().getTime()
  );
}

function certificateIsCA(certificate: Certificate): boolean {
  const extension = certificate.tbsCertificate.extensions?.find(
    candidate => candidate.extnID === id_ce_basicConstraints
  );
  if (!extension) return false;
  try {
    return AsnParser.parse(extension.extnValue, BasicConstraints).cA === true;
  } catch {
    return false;
  }
}

function certificatePoint(certificate: Certificate): Buffer | null {
  const info = certificate.tbsCertificate.subjectPublicKeyInfo;
  if (info.algorithm.algorithm !== EC_PUBLIC_KEY_OID || !info.algorithm.parameters) return null;
  if (!Buffer.from(new Uint8Array(info.algorithm.parameters)).equals(P256_NAMED_CURVE_DER)) {
    return null;
  }
  const point = Buffer.from(new Uint8Array(info.subjectPublicKey));
  if (point.length !== 65 || point[0] !== 0x04) return null;
  return point;
}

function nonceFromCertificate(certificate: Certificate): Buffer | null {
  const found = certificate.tbsCertificate.extensions?.filter(
    candidate => candidate.extnID === APPLE_APP_ATTEST_NONCE_OID
  );
  if (!found || found.length !== 1) return null;
  const extension = found[0];
  return parseAppleAttestNonceExtension(
    Buffer.from(
      extension.extnValue.buffer,
      extension.extnValue.byteOffset,
      extension.extnValue.byteLength
    )
  );
}

export type AppleAttestError =
  | 'INVALID_ATTEST_FORMAT'
  | 'CERT_CHAIN_INVALID'
  | 'RP_ID_MISMATCH'
  | 'NONCE_MISMATCH'
  | 'KEY_ID_MISMATCH';

// The key-not-found outcome is owned by the caller (`verifyAppleAdmission` in
// native-admission.ts), which resolves the key before calling this verifier,
// so this verifier only ever reports an invalid assertion.
export type AppleAssertionError = 'INVALID_ASSERTION';

/**
 * The clientDataHash App Attest binds a challenge with.
 *
 * `@expo/app-integrity` passes `Data(challenge.utf8)` through SHA-256 before
 * handing it to `DCAppAttestService`, so both the attestation nonce and the
 * assertion signature are over the hash of the challenge string's bytes. This
 * is the single definition of that convention — the assertion caller uses it
 * too, so the two paths cannot drift apart.
 */
export function appAttestClientDataHash(challenge: string): Buffer {
  return createHash('sha256').update(challenge, 'utf8').digest();
}

/**
 * Verify an Apple App Attest attestation object and return the extracted
 * credential ID and DER-encoded SPKI public key.
 *
 * Attestation bytes are base64-encoded, as received from the mobile client.
 */
export async function verifyAppleAttestation(
  attestationBase64: string,
  challenge: string,
  expectedKeyId: string,
  bundleId: string = resolveAppleAppBundleId(APPLE_APP_BUNDLE_ID),
  now: Date = new Date()
): Promise<
  | { ok: true; credentialId: Buffer; publicKeySpkiBase64: string }
  | { ok: false; error: AppleAttestError }
> {
  const buf = Buffer.from(attestationBase64, 'base64');

  const attestMap = decodeCborMap(buf);
  if (!attestMap) return { ok: false, error: 'INVALID_ATTEST_FORMAT' };
  if (attestMap.get('fmt') !== 'apple-appattest')
    return { ok: false, error: 'INVALID_ATTEST_FORMAT' };

  // Shortest possible attested authData: rpIdHash(32) + flags(1) + signCount(4)
  // + aaguid(16) + credIdLen(2). Anything shorter cannot hold the credential-ID
  // length prefix, and `readUInt16BE` would throw a RangeError instead of
  // failing closed. A real attestation always exceeds this.
  const authData = asBuffer(attestMap.get('authData'));
  if (!authData || authData.length < 55) return { ok: false, error: 'INVALID_ATTEST_FORMAT' };

  // RP ID hash check — authData bytes 0-31.
  // The RP ID is the full Apple App ID: TeamID.BundleID.
  const appId = `${APPLE_TEAM_ID}.${bundleId}`;
  const expectedRpIdHash = createHash('sha256').update(appId).digest();
  if (!authData.subarray(0, 32).equals(expectedRpIdHash)) {
    return { ok: false, error: 'RP_ID_MISMATCH' };
  }

  // The AAGUID names the attestation environment. Production accepts only
  // the production AAGUID; a development attestation for the same app must
  // not meet the production verifier.
  const aaguid = authData.subarray(37, 53);
  if (
    !aaguid.equals(APPLE_APP_ATTEST_AAGUIDS.production) &&
    !(developmentAttestationAllowed() && aaguid.equals(APPLE_APP_ATTEST_AAGUIDS.development))
  ) {
    return { ok: false, error: 'RP_ID_MISMATCH' };
  }

  const attStmt = attestMap.get('attStmt');
  if (!(attStmt instanceof Map)) return { ok: false, error: 'INVALID_ATTEST_FORMAT' };
  const x5c = attStmt.get('x5c');
  // Apple emits x5c as either [leaf, intermediate, root] or [leaf, intermediate];
  // those two shapes are accepted and nothing else.
  if (!Array.isArray(x5c) || x5c.length < 2 || x5c.length > 3) {
    return { ok: false, error: 'INVALID_ATTEST_FORMAT' };
  }
  const chainDer = x5c.map(entry => asBuffer(entry));
  if (chainDer.some(entry => entry === null)) {
    return { ok: false, error: 'INVALID_ATTEST_FORMAT' };
  }
  const chainBuffers = chainDer as Buffer[];

  // Certificate chain verification. Every certificate must be signed by the
  // next one in the array (leaf → intermediate → … → root) and the chain must
  // terminate at Apple's pinned App Attest root. The terminal certificate must
  // either be the pinned root itself or be signed by it.
  let chain: X509Certificate[];
  let parsedChain: Certificate[];
  try {
    chain = chainBuffers.map(der => new X509Certificate(der));
    parsedChain = chainBuffers.map(der => AsnParser.parse(der, Certificate));
  } catch {
    return { ok: false, error: 'CERT_CHAIN_INVALID' };
  }

  try {
    for (let i = 0; i < chain.length - 1; i++) {
      if (!chain[i].verify(chain[i + 1].publicKey)) {
        return { ok: false, error: 'CERT_CHAIN_INVALID' };
      }
    }
  } catch {
    return { ok: false, error: 'CERT_CHAIN_INVALID' };
  }

  const terminalCert = chain[chain.length - 1];
  const terminalFingerprint = createHash('sha256').update(terminalCert.raw).digest('hex');
  const terminalIsRoot = terminalFingerprint === APPLE_APP_ATTEST_ROOT_SHA256;
  if (chain.length === 3 && !terminalIsRoot) {
    return { ok: false, error: 'CERT_CHAIN_INVALID' };
  }
  if (!terminalIsRoot) {
    try {
      if (!terminalCert.verify(APPLE_APP_ATTEST_ROOT_CERT.publicKey)) {
        return { ok: false, error: 'CERT_CHAIN_INVALID' };
      }
    } catch {
      return { ok: false, error: 'CERT_CHAIN_INVALID' };
    }
  }

  for (let i = 1; i < parsedChain.length; i++) {
    if (!certificateIsCA(parsedChain[i])) {
      return { ok: false, error: 'CERT_CHAIN_INVALID' };
    }
  }
  if (!certificateValidAt(APPLE_APP_ATTEST_ROOT_PARSED, now)) {
    return { ok: false, error: 'CERT_CHAIN_INVALID' };
  }
  for (const certificate of parsedChain) {
    if (!certificateValidAt(certificate, now)) {
      return { ok: false, error: 'CERT_CHAIN_INVALID' };
    }
  }

  // Extract credential ID from authData
  const flagsByte = authData[32];
  if (flagsByte === undefined) return { ok: false, error: 'INVALID_ATTEST_FORMAT' };
  const flags = flagsByte;
  if (!(flags & 0x40)) return { ok: false, error: 'INVALID_ATTEST_FORMAT' }; // AT flag
  if (authData.readUInt32BE(33) !== 0) {
    return { ok: false, error: 'INVALID_ATTEST_FORMAT' };
  }

  let pos = 37; // rpIdHash(32) + flags(1) + signCount(4)
  pos += 16; // aaguid
  const credIdLen = authData.readUInt16BE(pos);
  pos += 2;
  if (credIdLen !== 32 || pos + credIdLen > authData.length) {
    return { ok: false, error: 'INVALID_ATTEST_FORMAT' };
  }
  const credentialId = authData.subarray(pos, pos + credIdLen);
  pos += credIdLen;

  // Verify keyId matches credential ID. Runs before the nonce hash because it
  // is a byte comparison on data already parsed.
  //
  // `DCAppAttestService.generateKey` hands back standard base64 (padded, `+`
  // and `/`), which the client forwards verbatim. Compare the decoded bytes,
  // never the re-encoded string: base64url of the same 32 bytes drops the
  // padding, so a string comparison against Apple's keyId never matches.
  // Node's base64 decoder accepts both alphabets, so either form works here.
  const expectedKeyIdBytes = Buffer.from(expectedKeyId, 'base64');
  if (!credentialId.equals(expectedKeyIdBytes)) {
    return { ok: false, error: 'KEY_ID_MISMATCH' };
  }

  // Structure validation of one COSE key plus Apple's optional extensions
  // map. The nonce below still covers every tail byte.
  const coseKey = parseAppleAttestAuthDataTail(authData.subarray(pos));
  if (!coseKey) return { ok: false, error: 'INVALID_ATTEST_FORMAT' };

  // Nonce check. Apple's nonce is SHA256(authData || clientDataHash).
  // `@expo/app-integrity` computes clientDataHash as SHA256 over the UTF-8
  // bytes of the challenge string it was handed, so hash the same bytes here.
  // The challenge is base64url ASCII, so the string is the wire form.
  const clientDataHash = appAttestClientDataHash(challenge);

  const expectedNonce = createHash('sha256')
    .update(Buffer.concat([authData, clientDataHash]))
    .digest('hex');

  const nonceExt = nonceFromCertificate(parsedChain[0]);
  if (!nonceExt || nonceExt.toString('hex') !== expectedNonce) {
    return { ok: false, error: 'NONCE_MISMATCH' };
  }

  // The credential certificate's P-256 key, the keyId, and the attested COSE
  // key must name the same key.
  const leafPoint = certificatePoint(parsedChain[0]);
  if (!leafPoint) return { ok: false, error: 'CERT_CHAIN_INVALID' };
  if (!createHash('sha256').update(leafPoint).digest().equals(expectedKeyIdBytes)) {
    return { ok: false, error: 'KEY_ID_MISMATCH' };
  }
  const coseX = asBuffer(coseKey.get(-2));
  const coseY = asBuffer(coseKey.get(-3));
  if (
    !coseX ||
    !coseY ||
    coseX.length !== 32 ||
    coseY.length !== 32 ||
    !leafPoint.subarray(1, 33).equals(coseX) ||
    !leafPoint.subarray(33, 65).equals(coseY)
  ) {
    return { ok: false, error: 'KEY_ID_MISMATCH' };
  }

  // Export the parsed COSE key as SPKI DER.
  let publicKeySpkiBase64: string;
  try {
    publicKeySpkiBase64 = coseKeyToPublicKey(coseKey)
      .export({ type: 'spki', format: 'der' })
      .toString('base64');
  } catch {
    return { ok: false, error: 'INVALID_ATTEST_FORMAT' };
  }

  return { ok: true, credentialId, publicKeySpkiBase64 };
}

/** asn1js tag classes are 1-indexed: 1 = universal, 3 = context-specific. */
const ASN1_CLASS_CONTEXT = 3;

/**
 * Decode the Apple nonce extension's value: `SEQUENCE { [1] EXPLICIT OCTET STRING }`.
 *
 * Exported so the grammar can be unit tested without re-signing a certificate.
 * Every level must be exactly the structure Apple emits, and no trailing bytes
 * are tolerated, so a malformed value returns null instead of a partial read.
 */
export function parseAppleAttestNonceExtension(extnValue: Buffer): Buffer | null {
  const { result, offset } = asn1js.fromBER(extnValue, {
    encodingRules: 'DER',
    requireFullInput: true,
  });
  if (offset === -1) return null;

  if (!(result instanceof asn1js.Sequence)) return null;
  const sequenceItems = result.valueBlock.value;
  if (sequenceItems.length !== 1) return null;

  const tagged = sequenceItems[0];
  if (!(tagged instanceof asn1js.Constructed)) return null;
  if (tagged.idBlock.tagClass !== ASN1_CLASS_CONTEXT || tagged.idBlock.tagNumber !== 1) return null;

  const taggedItems = tagged.valueBlock.value;
  if (taggedItems.length !== 1) return null;

  const nonce = taggedItems[0];
  if (!(nonce instanceof asn1js.OctetString)) return null;

  return Buffer.from(nonce.valueBlock.valueHexView);
}

/**
 * Extract the nonce from the Apple App Attest credential certificate.
 *
 * The certificate is parsed as X.509 and the extension is located by OID, so a
 * nonce-shaped byte run elsewhere in the certificate cannot be mistaken for the
 * extension. Returns null when the certificate, the extension, or the nested
 * value is missing or malformed.
 */
export function extractAppleAttestNonce(certDer: Buffer): Buffer | null {
  try {
    const certificate = AsnParser.parse(certDer, Certificate);
    return nonceFromCertificate(certificate);
  } catch {
    return null;
  }
}

/**
 * Convert a COSE EC2 P-256 key (CBOR map with integer labels) to a public key.
 *
 * The COSE coordinates go through a JWK, so Node builds the SPKI encoding and
 * validates the point instead of this module hand-writing DER.
 *
 * Exported so Apple's published sample key can be checked without forging a
 * certificate.
 */
export function coseKeyToPublicKey(coseKey: Map<unknown, unknown>) {
  // COSE labels: 1=kty, -1=crv, -2=x, -3=y (all integers)
  if (coseKey.get(1) !== 2) throw new Error('not EC2');
  if (coseKey.get(-1) !== 1) throw new Error('not P-256');
  const x = asBuffer(coseKey.get(-2));
  const y = asBuffer(coseKey.get(-3));
  if (!x || !y) throw new Error('missing coordinates');
  if (x.length !== 32 || y.length !== 32) throw new Error('invalid coordinate length');

  return createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: x.toString('base64url'),
      y: y.toString('base64url'),
    },
    format: 'jwk',
  });
}

// ── Assertion verification ────────────────────────────────────────────────

/**
 * Verify an Apple App Attest assertion using a previously stored public key.
 *
 * Returns the sign count from the authenticator data so the caller can
 * enforce a strictly increasing counter.
 */
export async function verifyAppleAssertion(
  clientDataHash: Buffer,
  assertionBase64: string,
  publicKeySpkiBase64: string,
  bundleId: string = resolveAppleAppBundleId(APPLE_APP_BUNDLE_ID)
): Promise<{ ok: true; signCount: number } | { ok: false; error: AppleAssertionError }> {
  const assertionBuf = Buffer.from(assertionBase64, 'base64');

  const assertionMap = decodeCborMap(assertionBuf);
  if (!assertionMap) return { ok: false, error: 'INVALID_ASSERTION' };

  const signature = asBuffer(assertionMap.get('signature'));
  const authenticatorData = asBuffer(assertionMap.get('authenticatorData'));
  if (!signature || !authenticatorData) {
    return { ok: false, error: 'INVALID_ASSERTION' };
  }

  // Extract sign count from authenticatorData (bytes 33-36, big-endian uint32)
  if (authenticatorData.length < 37) {
    return { ok: false, error: 'INVALID_ASSERTION' };
  }

  // The assertion carries the same RP ID binding as the attestation:
  // authData bytes 0-31 must be SHA256(TeamID.BundleID) for this app, or a
  // signature made for a different app verifies against the stored key.
  const expectedAssertionRpIdHash = createHash('sha256')
    .update(`${APPLE_TEAM_ID}.${bundleId}`)
    .digest();
  if (!authenticatorData.subarray(0, 32).equals(expectedAssertionRpIdHash)) {
    return { ok: false, error: 'INVALID_ASSERTION' };
  }
  const signCount = authenticatorData.readUInt32BE(33);

  // Apple: nonce = SHA256(authenticatorData || clientDataHash), and the
  // signature must be valid for nonce. The Secure Enclave signs nonce as the
  // message with ECDSA-SHA256, so the verifier hashes nonce once more. Feeding
  // the unhashed concatenation drops one hash and rejects every real assertion.
  const nonce = createHash('sha256')
    .update(Buffer.concat([authenticatorData, clientDataHash]))
    .digest();
  try {
    const publicKeyDer = Buffer.from(publicKeySpkiBase64, 'base64');
    const verify = createVerify('sha256');
    verify.update(nonce);
    verify.end();
    if (!verify.verify({ key: publicKeyDer, format: 'der', type: 'spki' }, signature)) {
      return { ok: false, error: 'INVALID_ASSERTION' };
    }
  } catch {
    return { ok: false, error: 'INVALID_ASSERTION' };
  }

  return { ok: true, signCount };
}
