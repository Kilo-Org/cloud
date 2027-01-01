/**
 * Focused tests for the Apple App Attest verifier (`native-admission-apple.ts`).
 *
 * The chain fixtures are real Apple App Attest material:
 * - `REAL_LEAF_DER` is a credential certificate (credCert) and
 *   `REAL_INTERMEDIATE_DER` is its issuer "Apple App Attestation CA 1",
 *   captured from a real attestation. The tests pass a timestamp inside the
 *   fixture certificate's validity window.
 * - `REAL_ROOT_DER` is Apple's published "Apple App Attestation Root CA".
 * - `EVIL_ROOT_DER` / `EVIL_LEAF_DER` are a self-signed root and a leaf it
 *   signs; their signatures verify but they are not Apple's.
 */
import { beforeAll, describe, expect, test } from '@jest/globals';
import { createHash, createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { createRequire } from 'node:module';
import { decode as decodeCbor, decodeSequence } from 'cbor2';
import type * as NativeAdmissionApple from './native-admission-apple';
import {
  appAttestClientDataHash,
  verifyAppleAttestation,
  verifyAppleAssertion,
  extractAppleAttestNonce,
  parseAppleAttestNonceExtension,
  parseAppleAttestAuthDataTail,
  coseKeyToPublicKey,
} from './native-admission-apple';

jest.mock('@sentry/nextjs', () => ({
  captureMessage: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  APPLE_TEAM_ID: 'WRPHYY66V6',
  APPLE_APP_BUNDLE_ID: 'com.reelreel.app.dev',
}));

// Real Apple App Attest credential certificate (dev-signed build, 2026-07).
const REAL_LEAF_DER = Buffer.from(
  'MIID3TCCA2KgAwIBAgIGAZ9IpNaMMAoGCCqGSM49BAMCME8xIzAhBgNVBAMMGkFwcGxlIEFwcCBBdHRlc3RhdGlvbiBDQSAxMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9ybmlhMB4XDTI2MDcwODIwNDk1MFoXDTI2MDcxMTIwNDk1MFowgZExSTBHBgNVBAMMQDFjODI3NDAwOTI5ZmZkOTRmMTg3YTcxZGFmNWY5Y2NlYTRlZDI4YmQ1NTk0YTRlZWNiMzEyY2E3N2M1OTA1YjYxGjAYBgNVBAsMEUFBQSBDZXJ0aWZpY2F0aW9uMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9ybmlhMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEp0c9CJJCNWYRhvcOBz0MldGUG+LQKk5dzNC1703zM0uZPHJ9ZSjyi/u5A8Xoc745s/2U8b4cfPrFKs+lF3C7wKOCAeUwggHhMAwGA1UdEwEB/wQCMAAwDgYDVR0PAQH/BAQDAgTwMBQGA1UdJQQNMAsGCSqGSIb3Y2QEGDB9BgkqhkiG92NkCAUEcDBupAMCAQq/iTADAgEAv4kxAwIBAL+JMgMCAQC/iTMDAgEAv4k0IQQfN1JQSFlZNjZVNi5jb20ucmVhbHJlZWwuYXBwLmRldr+JNgMCAQS/iTcDAgEAv4k5AwIBAL+JOgMCAQC/iTsDAgEAqgMCAQAwgZwGCSqGSIb3Y2QIBwSBjjCBi7+KeAYEBDI2LjW/iFADAgEAv4p5CQQHMS4wLjIyM7+KewcEBTIzRjc3v4p8BgQEMjYuNb+KfQYEBDI2LjW/in4DAgEAv4sKDwQNMjMuNi43Ny4wLjAsML+LCw8EDTIzLjYuNzcuMC4wLDC/iwwPBA0yMy42Ljc3LjAuMCwwv4gCCgQIaXBob25lb3MwMwYJKoZIhvdjZAgCBCYwJKEiBCBcuc+AqQ9zUC7BfyqA5kdr0zQCVF1wd/JLoctSwifqOzBYBgkqhkiG92NkCAYESzBJo0cERTBDDAIxMTA9MAoMA29rZKEDAQH/MAkMAm9hoQMBAf8wCwwEb3NnbqEDAQH/MAsMBG9kZWyhAwEB/zAKDANvY2uhAwEB/zAKBggqhkjOPQQDAgNpADBmAjEA+im5HLrobxIOPTgeAebtPRJCEKYhd0bK2TPJ4+HieYLRJl7eKqq3GVz+3jAGlO2dAjEAuE52drtf8/eY+BwVmJ1LTayePv5Vv/3IjceVUSmGl1WhS76nsgFzlwHIi70JCnbS',
  'base64'
);

// Real Apple App Attest intermediate "Apple App Attestation CA 1".
const REAL_INTERMEDIATE_DER = Buffer.from(
  'MIICQzCCAcigAwIBAgIQCbrF4bxAGtnUU5W8OBoIVDAKBggqhkjOPQQDAzBSMSYwJAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwKQXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODM5NTVaFw0zMDAzMTMwMDAwMDBaME8xIzAhBgNVBAMMGkFwcGxlIEFwcCBBdHRlc3RhdGlvbiBDQSAxMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9ybmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAErls3oHdNebI1j0Dn0fImJvHCX+8XgC3qs4JqWYdP+NKtFSV4mqJmBBkSSLY8uWcGnpjTY71eNw+/oI4ynoBzqYXndG6jWaL2bynbMq9FXiEWWNVnr54mfrJhTcIaZs6Zo2YwZDASBgNVHRMBAf8ECDAGAQH/AgEAMB8GA1UdIwQYMBaAFKyREFMzvb5oQf+nDKnl+url5YqhMB0GA1UdDgQWBBQ+410cBBmpybQx+IR01uHhV3LjmzAOBgNVHQ8BAf8EBAMCAQYwCgYIKoZIzj0EAwMDaQAwZgIxALu+iI1zjQUCz7z9Zm0JV1A1vNaHLD+EMEkmKe3R+RToeZkcmui1rvjTqFQz97YNBgIxAKs47dDMge0ApFLDukT5k2NlU/7MKX8utN+fXr5aSsq2mVxLgg35BDhveAe7WJQ5tw==',
  'base64'
);

// Apple App Attestation Root CA (published by Apple).
const REAL_ROOT_DER = Buffer.from(
  'MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYwJAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwKQXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNaFw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlvbiBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9ybmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdhNbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9auYen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYwCgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijVoyFraWVIyd/dganmrduC1bmTBGwD',
  'base64'
);

// The 32-byte nonce embedded in REAL_LEAF_DER's nonce extension.
const REAL_LEAF_NONCE = Buffer.from(
  '5cb9cf80a90f73502ec17f2a80e6476bd33402545d7077f24ba1cb52c227ea3b',
  'hex'
);

// REAL_LEAF_DER is valid 2026-07-08T20:49:50Z..2026-07-11T20:49:50Z.
const REAL_NOW = new Date('2026-07-09T12:00:00Z');
const EVIL_NOW = new Date('2026-09-01T00:00:00Z');

// A self-signed "evil" root CA and a leaf it signs. The signatures verify,
// but the chain does not terminate at Apple's pinned root.
const EVIL_ROOT_DER = Buffer.from(
  'MIIBvDCCAWGgAwIBAgIUIxhcSnRbntcgs+evcUEOTTktwp8wCgYIKoZIzj0EAwIwMzEdMBsGA1UEAwwURXZpbCBBcHAgQXR0ZXN0IFJvb3QxEjAQBgNVBAoMCUV2aWwgSW5jLjAeFw0yNjA4MDUwMzIxMzFaFw0zNjA4MDIwMzIxMzFaMDMxHTAbBgNVBAMMFEV2aWwgQXBwIEF0dGVzdCBSb290MRIwEAYDVQQKDAlFdmlsIEluYy4wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATnRhkpT7LAa0PA1UNo9bfiGCMjI7RIG6DdfmfTk9J20LvwFTMQJR7uKUKUsScXumPTPFVCbtGgZoEP0g54oCZto1MwUTAdBgNVHQ4EFgQUFk31dBJCbk+jPpEAOcn9yBg5wW8wHwYDVR0jBBgwFoAUFk31dBJCbk+jPpEAOcn9yBg5wW8wDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNJADBGAiEAkmxKmg21yRda1YyW+xPq7yS06t1t+Xj2g7xM0ciynaUCIQDe5KxJREZiI6vcTEPGI7Nu1MB1N6UhMjm0LoADJbMnaA==',
  'base64'
);

const EVIL_LEAF_DER = Buffer.from(
  'MIIBnzCCAUWgAwIBAgIUHFYSRgS0w/DiuO80iY+c7OnmhjwwCgYIKoZIzj0EAwIwMzEdMBsGA1UEAwwURXZpbCBBcHAgQXR0ZXN0IFJvb3QxEjAQBgNVBAoMCUV2aWwgSW5jLjAeFw0yNjA4MDUwMzIxMzFaFw0zNjA4MDIwMzIxMzFaMCgxEjAQBgNVBAMMCWV2aWwtbGVhZjESMBAGA1UECgwJRXZpbCBJbmMuMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEl6PL3kSmTAq1Q7R8gxaI83CBx3g11xxSGC5F/+yTlma4TMHfbWeZd4eFZpiWgKDmydYwkmY8QbadBBuT8GwaHKNCMEAwHQYDVR0OBBYEFNzed4Bs2iyp5DAB825XHV7hMdBXMB8GA1UdIwQYMBaAFBZN9XQSQm5Poz6RADnJ/cgYOcFvMAoGCCqGSM49BAMCA0gAMEUCIFWqf+29jpyO3XSz5XAn91Y03Z8K0f6eNjE50yYH80LIAiEAt6erE0yuB+3k0wWPKAuabJs4WWPrk2BVYpvmYzZ71kU=',
  'base64'
);

// ── Apple's published sample (Attestation Object Validation Guide) ─────────
//
// https://developer.apple.com/documentation/devicecheck/attestation-object-validation-guide
// Team `1234567890`, bundle `com.example.myapp`, challenge
// `example_server_challenge`. Its authData appends an Apple extensions map
// (`apple_bundle_version_01`, `apple_validation_category_01`) after the COSE
// key, which is exactly the shape the verifier used to reject. The certificate
// and authData bytes are copied verbatim from the guide; the attestation object
// is rebuilt from them because only `fmt`, `attStmt.x5c`, and `authData` are
// read (the guide's `receipt` is unused).
const APPLE_SAMPLE_LEAF_DER = Buffer.from(
  'MIIEHTCCA6OgAwIBAgIGAZ2xPwtOMAoGCCqGSM49BAMCME8xIzAhBgNVBAMMGkFwcGxlIEFwcCBBdHRlc3RhdGlvbiBDQSAx' +
    'MRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9ybmlhMB4XDTI2MDQyMDE4MTMxMloXDTI2MDQyMzE4MTMx' +
    'MlowgZExSTBHBgNVBAMMQGNlMDQ5OGY1ODQ4M2ZiYjRkYTBkN2IyYzYzYTVhNTM4ZjU1MmQ0YWRjYjlhNGZhOTE2MTk1YzQ5' +
    'NjEzZTY1NWQxGjAYBgNVBAsMEUFBQSBDZXJ0aWZpY2F0aW9uMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxp' +
    'Zm9ybmlhMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEQzJUSs8yPbd0RDyq8zn1bn6VxyT6wsFCWfNl4kRWULK1+yhbz1Sb' +
    'y2BZRBLnaCokJ+6tqftS3+0LGrF+0J+pvaOCAiYwggIiMAwGA1UdEwEB/wQCMAAwDgYDVR0PAQH/BAQDAgTwMBQGA1UdJQQN' +
    'MAsGCSqGSIb3Y2QEGDB6BgkqhkiG92NkCAUEbTBrpAMCAQq/iTADAgEAv4kxAwIBAL+JMgMCAQC/iTMDAgEAv4k0HgQcMTIz' +
    'NDU2Nzg5MC5jb20uZXhhbXBsZS5teWFwcL+JNgMCAQS/iTcDAgEAv4k5AwIBAL+JOgMCAQC/iTsDAgEAqgMCAQAwgeAGCSqG' +
    'SIb3Y2QIBwSB0jCBz7+KeAYEBDI3LjC/iFADAgECv4p5CQQHMS4wLjIxNr+KewkEBzI0QTMyNWK/inwGBAQyNy4wv4p9BgQE' +
    'MjcuML+KfgMCAQC/in8DAgEAv4sAAwIBAL+LAQMCAQC/iwIDAgEAv4sDAwIBAL+LBAMCAQG/iwUDAgEAv4sKEAQOMjQuMS4z' +
    'MjUuMC4yLDC/iwsQBA4yNC4xLjMyNS4wLjIsML+LDBAEDjI0LjEuMzI1LjAuMiwwv4gCCgQIaXBob25lb3O/iAUKBAhJbnRl' +
    'cm5hbDAzBgkqhkiG92NkCAIEJjAkoSIEIIe30G2TpClORvAR5mtsxADwurIHKZdsYZWAtCrmC/9uMFgGCSqGSIb3Y2QIBgRL' +
    'MEmjRwRFMEMMAjExMD0wCgwDb2tkoQMBAf8wCQwCb2GhAwEB/zALDARvc2duoQMBAf8wCwwEb2RlbKEDAQH/MAoMA29ja6ED' +
    'AQH/MAoGCCqGSM49BAMCA2gAMGUCMCG8x2j20SnJtrGuCbw1sk1+NMs/VNm8sRcU4aPhyDNB3mMBdxy8gNza6r91g8v1HQIx' +
    'AKTqMS+83kFdMob2rD3t9fnNWWLhA8RFOqw64XhXFTEWXqb1ddPoRcYCFlTEqULtPQ==',
  'base64'
);

// The guide's authData: 226 bytes ending with the extensions map.
const APPLE_SAMPLE_AUTH_DATA = Buffer.from(
  '9EZtaPketsEGIMt+Y8coMkRoXuHWRntUFg51MXIFfwNAAAAAAGFwcGF0dGVzdAAAAAAAAAAAIM4EmPWEg/u02g17LGOlpTj1' +
    'UtSty5pPqRYZXElhPmVdpQECAyYgASFYIEMyVErPMj23dEQ8qvM59W5+lcck+sLBQlnzZeJEVlCyIlggtfsoW89Um8tgWUQS' +
    '52gqJCfuran7Ut/tCxqxftCfqb2id2FwcGxlX2J1bmRsZV92ZXJzaW9uXzAxYTF4HGFwcGxlX3ZhbGlkYXRpb25fY2F0ZWdv' +
    'cnlfMDFEAQAAAA==',
  'base64'
);

const APPLE_SAMPLE_CHALLENGE = 'example_server_challenge';
// Guide: keyId for the sample key, standard base64.
const APPLE_SAMPLE_KEY_ID = 'zgSY9YSD+7TaDXssY6WlOPVS1K3Lmk+pFhlcSWE+ZV0=';

// ── CBOR encoding helpers (the verifier decodes CBOR, so the tests encode) ──

function cborHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
  const out = Buffer.alloc(3);
  out[0] = (major << 5) | 25;
  out.writeUInt16BE(length, 1);
  return out;
}

function cborText(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([cborHead(3, bytes.length), bytes]);
}

function cborBytes(value: Buffer): Buffer {
  return Buffer.concat([cborHead(2, value.length), value]);
}

function cborInt(value: number): Buffer {
  if (value >= 0) return cborHead(0, value);
  return cborHead(1, -1 - value);
}

function cborArray(items: Buffer[]): Buffer {
  return Buffer.concat([cborHead(4, items.length), ...items]);
}

function cborMap(entries: Array<[Buffer, Buffer]>): Buffer {
  const body = Buffer.concat(entries.flatMap(([key, value]) => [key, value]));
  return Buffer.concat([cborHead(5, entries.length), body]);
}

/** Build a COSE EC2 P-256 key map with fixed-length coordinates. */
function buildCoseKey(): Buffer {
  return cborMap([
    [cborInt(1), cborInt(2)], // kty = EC2
    [cborInt(-1), cborInt(1)], // crv = P-256
    [cborInt(-2), cborBytes(Buffer.alloc(32, 0xaa))],
    [cborInt(-3), cborBytes(Buffer.alloc(32, 0xbb))],
  ]);
}

/** Build an Apple `extensions` map with the two documented keys. */
function buildAppleExtensions(opts: {
  bundleVersion?: Buffer;
  validationCategory?: Buffer;
}): Buffer {
  return cborMap([
    [cborText('apple_bundle_version_01'), opts.bundleVersion ?? cborText('1')],
    [
      cborText('apple_validation_category_01'),
      opts.validationCategory ?? cborBytes(Buffer.from([1, 0, 0, 0])),
    ],
  ]);
}

function buildAuthData(opts: {
  rpIdHash: Buffer;
  credentialId: Buffer;
  coseKey: Buffer;
  /** Appended after the COSE key, as current iOS does. Omitted for legacy. */
  extensions?: Buffer;
  signCount?: number;
  credentialIdLength?: number;
}): Buffer {
  const credIdLen = Buffer.alloc(2);
  credIdLen.writeUInt16BE(opts.credentialIdLength ?? opts.credentialId.length);
  const signCount = Buffer.alloc(4);
  signCount.writeUInt32BE(opts.signCount ?? 0);
  return Buffer.concat([
    opts.rpIdHash,
    Buffer.from([0x40]), // AT flag set
    signCount,
    Buffer.concat([Buffer.from('appattest'), Buffer.alloc(7)]), // production aaguid
    credIdLen,
    opts.credentialId,
    opts.coseKey,
    opts.extensions ?? Buffer.alloc(0),
  ]);
}

function buildAttestation(x5c: Buffer[], authData: Buffer): string {
  const attStmt = cborMap([[cborText('x5c'), cborArray(x5c.map(cborBytes))]]);
  const object = cborMap([
    [cborText('fmt'), cborText('apple-appattest')],
    [cborText('attStmt'), attStmt],
    [cborText('authData'), cborBytes(authData)],
  ]);
  return object.toString('base64');
}

// ── clientDataHash convention ──────────────────────────────────────────────

describe('appAttestClientDataHash', () => {
  test('hashes the UTF-8 bytes of the challenge string', () => {
    // `@expo/app-integrity` computes SHA256(Data(challenge.utf8)) before calling
    // DCAppAttestService. Both sides must agree or every attestation and every
    // assertion fails with a nonce or signature mismatch.
    const challenge = 'c2VydmVyLWNoYWxsZW5nZQ';
    expect(appAttestClientDataHash(challenge)).toEqual(
      createHash('sha256').update(Buffer.from(challenge, 'utf8')).digest()
    );
  });

  test('does not base64url-decode the challenge first', () => {
    const challenge = 'c2VydmVyLWNoYWxsZW5nZQ';
    expect(appAttestClientDataHash(challenge)).not.toEqual(
      createHash('sha256').update(Buffer.from(challenge, 'base64url')).digest()
    );
  });
});

// ── Certificate chain verification ─────────────────────────────────────────

describe('verifyAppleAttestation certificate chain', () => {
  const teamId = 'WRPHYY66V6';
  const bundleId = 'com.reelreel.app.dev';
  const rpIdHash = createHash('sha256').update(`${teamId}.${bundleId}`).digest();
  // Apple's keyId is the SHA-256 of the public key in standard base64, so 32
  // bytes and a `=` pad. Build the fixture the way the device does; base64url
  // here would hide the padding mismatch that broke every real attestation.
  const credentialId = createHash('sha256').update('device-key').digest();
  const keyId = credentialId.toString('base64');
  const challenge = 'c2VydmVyLWNoYWxsZW5nZQ'; // arbitrary base64url bytes

  function attestationFor(x5c: Buffer[]): string {
    const authData = buildAuthData({ rpIdHash, credentialId, coseKey: buildCoseKey() });
    return buildAttestation(x5c, authData);
  }

  test('accepts the real Apple [leaf, intermediate] chain shape', async () => {
    const result = await verifyAppleAttestation(
      attestationFor([REAL_LEAF_DER, REAL_INTERMEDIATE_DER]),
      challenge,
      keyId,
      bundleId,
      REAL_NOW
    );

    // A real Apple chain must pass the certificate-chain, RP ID, flags, and
    // credential-ID checks. The fixture's nonce is fixed and cannot be
    // reproduced from new authData, so the verifier must stop at
    // NONCE_MISMATCH — never at CERT_CHAIN_INVALID.
    expect(result).toEqual({ ok: false, error: 'NONCE_MISMATCH' });
  });

  test('accepts the real Apple [leaf, intermediate, root] chain shape', async () => {
    const result = await verifyAppleAttestation(
      attestationFor([REAL_LEAF_DER, REAL_INTERMEDIATE_DER, REAL_ROOT_DER]),
      challenge,
      keyId,
      bundleId,
      REAL_NOW
    );
    expect(result).toEqual({ ok: false, error: 'NONCE_MISMATCH' });
  });

  test('rejects a chain that terminates at an unpinned root', async () => {
    const result = await verifyAppleAttestation(
      attestationFor([EVIL_LEAF_DER, EVIL_ROOT_DER]),
      challenge,
      keyId,
      bundleId,
      EVIL_NOW
    );
    expect(result).toEqual({ ok: false, error: 'CERT_CHAIN_INVALID' });
  });

  test('accepts the standard-base64 keyId the device sends', async () => {
    // Regression: comparing `credentialId.toString('base64url')` against
    // Apple's padded standard-base64 keyId never matched, so every first-time
    // attestation was refused with ADMISSION_REQUIRED. Reaching NONCE_MISMATCH
    // proves the credential-ID check passed.
    expect(keyId).toMatch(/=$/);
    const result = await verifyAppleAttestation(
      attestationFor([REAL_LEAF_DER, REAL_INTERMEDIATE_DER]),
      challenge,
      keyId,
      bundleId,
      REAL_NOW
    );
    expect(result).toEqual({ ok: false, error: 'NONCE_MISMATCH' });
  });

  test('accepts the same key id in base64url form', async () => {
    const result = await verifyAppleAttestation(
      attestationFor([REAL_LEAF_DER, REAL_INTERMEDIATE_DER]),
      challenge,
      credentialId.toString('base64url'),
      bundleId,
      REAL_NOW
    );
    expect(result).toEqual({ ok: false, error: 'NONCE_MISMATCH' });
  });

  test('rejects a key id that is not the credential id', async () => {
    const result = await verifyAppleAttestation(
      attestationFor([REAL_LEAF_DER, REAL_INTERMEDIATE_DER]),
      challenge,
      createHash('sha256').update('other-key').digest('base64'),
      bundleId,
      REAL_NOW
    );
    expect(result).toEqual({ ok: false, error: 'KEY_ID_MISMATCH' });
  });

  test('rejects authData too short to hold the credential-ID length', async () => {
    // 37 to 54 bytes cleared the old floor but cannot be parsed: readUInt16BE(53)
    // throws a RangeError, which the route surfaces as a 500 instead of a
    // refusal. Malformed authData must keep failing closed.
    const full = buildAuthData({ rpIdHash, credentialId, coseKey: buildCoseKey() });

    for (const length of [37, 48, 54]) {
      const result = await verifyAppleAttestation(
        buildAttestation([REAL_LEAF_DER, REAL_INTERMEDIATE_DER], full.subarray(0, length)),
        challenge,
        keyId,
        bundleId,
        REAL_NOW
      );
      expect(result).toEqual({ ok: false, error: 'INVALID_ATTEST_FORMAT' });
    }
  });

  test('rejects a chain whose signatures do not verify', async () => {
    // The real leaf is signed by the intermediate, not by the root.
    const result = await verifyAppleAttestation(
      attestationFor([REAL_LEAF_DER, REAL_ROOT_DER]),
      challenge,
      keyId,
      bundleId,
      REAL_NOW
    );
    expect(result).toEqual({ ok: false, error: 'CERT_CHAIN_INVALID' });
  });

  test('accepts only the two documented x5c shapes', async () => {
    const chains = [
      [REAL_LEAF_DER],
      [REAL_LEAF_DER, REAL_INTERMEDIATE_DER, REAL_ROOT_DER, REAL_ROOT_DER],
    ];
    for (const chain of chains) {
      const result = await verifyAppleAttestation(
        attestationFor(chain),
        challenge,
        keyId,
        bundleId,
        REAL_NOW
      );
      expect(result).toEqual({ ok: false, error: 'INVALID_ATTEST_FORMAT' });
    }
  });

  test('returns RP_ID_MISMATCH for a foreign RP ID', async () => {
    const wrongRpId = createHash('sha256').update('OTHERTEAM.com.example.app').digest();
    const authData = buildAuthData({ rpIdHash: wrongRpId, credentialId, coseKey: buildCoseKey() });
    const result = await verifyAppleAttestation(
      buildAttestation([REAL_LEAF_DER, REAL_INTERMEDIATE_DER, REAL_ROOT_DER], authData),
      challenge,
      keyId,
      bundleId,
      REAL_NOW
    );
    expect(result).toEqual({ ok: false, error: 'RP_ID_MISMATCH' });
  });

  test('rejects a string that is not base64-encoded CBOR', async () => {
    // `Buffer.from(..., 'base64')` never throws; it drops the characters it
    // cannot decode and yields garbage bytes, which the CBOR decoder refuses.
    const result = await verifyAppleAttestation('not base64 or cbor', challenge, keyId, bundleId);
    expect(result).toEqual({ ok: false, error: 'INVALID_ATTEST_FORMAT' });
  });
});

// ── Apple's published sample and authenticator-data extensions ────────────
//
// Current App Attest objects append an `extensions` map after the COSE key, and
// a single-item decode of the tail throws `Extra data in input` — the failure
// class behind INVALID_ATTEST_FORMAT. Apple's public sample has that shape;
// these tests lock the parser to it without changing certificate, nonce, or
// signature rules.

describe("Apple's published attestation sample", () => {
  // The guide appends the challenge's UTF-8 bytes to authData and hashes the
  // concatenation; `verifyAppleAttestation` hashes the challenge it is given
  // first, per the mobile client. The tail parser, the key conversion, and the
  // certificate's nonce are therefore checked directly against the sample.
  const credentialIdOffset = 37 + 16 + 2;
  const tail = APPLE_SAMPLE_AUTH_DATA.subarray(
    credentialIdOffset + APPLE_SAMPLE_AUTH_DATA.readUInt16BE(53)
  );

  test('the tail is a COSE key followed by the Apple extensions map', () => {
    const items = [...decodeSequence(tail, { preferMap: true })];
    expect(items).toHaveLength(2);

    const extensions = items[1] as Map<unknown, unknown>;
    // The guide's prose says `apple_bundle_version_01` is "1.0" for a bundle
    // version of "1.0", but the signed authData in this same sample carries
    // "1". The signed bytes are authoritative, so assert them and only require
    // the documented String type, never a specific version.
    expect(extensions.get('apple_bundle_version_01')).toBe('1');
    // The guide's prose calls the category a UInt32 `1`, but the signed bytes
    // are the four-byte string `01 00 00 00` (little-endian). The verifier only
    // checks the documented four-byte shape because it does not interpret the
    // value.
    expect(extensions.get('apple_validation_category_01')).toEqual(Buffer.from([1, 0, 0, 0]));

    const coseKey = parseAppleAttestAuthDataTail(tail);
    expect(coseKey).not.toBeNull();
    expect(
      coseKeyToPublicKey(coseKey!).export({ type: 'spki', format: 'der' }).toString('base64')
    ).toBe(
      'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEQzJUSs8yPbd0RDyq8zn1bn6VxyT6wsFCWfNl4kRWULK1+yhbz1Sby2BZRBLnaCokJ+6tqftS3+0LGrF+0J+pvQ=='
    );
  });

  test("the guide's keyId is the SHA-256 of the sample public key", () => {
    const coseKey = parseAppleAttestAuthDataTail(tail);
    const point = Buffer.concat([
      Buffer.from([0x04]),
      Buffer.from(coseKey!.get(-2) as Uint8Array),
      Buffer.from(coseKey!.get(-3) as Uint8Array),
    ]);
    expect(createHash('sha256').update(point).digest('base64')).toBe(APPLE_SAMPLE_KEY_ID);
  });

  test("the credential certificate carries the guide's nonce over the whole tail", () => {
    // The nonce is SHA256(authData || challengeBytes) over the *entire*
    // authData, extensions map included, so the map cannot be swapped without
    // breaking this check.
    const nonce = createHash('sha256')
      .update(Buffer.concat([APPLE_SAMPLE_AUTH_DATA, Buffer.from(APPLE_SAMPLE_CHALLENGE, 'utf8')]))
      .digest();
    expect(nonce.toString('base64')).toBe('h7fQbZOkKU5G8BHma2zEAPC6sgcpl2xhlYC0KuYL/24=');
    expect(extractAppleAttestNonce(APPLE_SAMPLE_LEAF_DER)).toEqual(nonce);
  });

  test('a single-item decode of the tail reproduces the failure class', () => {
    // The pre-fix verifier decoded the whole tail as one CBOR item. On this
    // Apple-produced tail that throws `Extra data in input`, the class of
    // failure behind INVALID_ATTEST_FORMAT.
    expect(() => decodeCbor(tail, { preferMap: true })).toThrow(/Extra data in input/);
    expect(parseAppleAttestAuthDataTail(tail)).not.toBeNull();
  });
});

describe('parseAppleAttestAuthDataTail', () => {
  const tail = APPLE_SAMPLE_AUTH_DATA.subarray(
    37 + 16 + 2 + APPLE_SAMPLE_AUTH_DATA.readUInt16BE(53)
  );

  test('accepts a legacy tail that is only the COSE key', () => {
    // Pre-extension App Attest objects end at the key. Requiring the extension
    // map would break them, so they must still parse.
    const legacy = buildCoseKey();
    expect(parseAppleAttestAuthDataTail(legacy)).not.toBeNull();
  });

  test('accepts the key plus the documented extensions map', () => {
    expect(parseAppleAttestAuthDataTail(tail)).not.toBeNull();
  });

  test('rejects bytes appended after the extension map', () => {
    for (const trailer of [Buffer.from([0x00]), Buffer.from([0x01]), Buffer.from([0xa0])]) {
      expect(parseAppleAttestAuthDataTail(Buffer.concat([tail, trailer]))).toBeNull();
    }
  });

  test('rejects garbage after the extension map', () => {
    expect(parseAppleAttestAuthDataTail(Buffer.concat([tail, Buffer.from([0xff])]))).toBeNull();
  });

  test('rejects a truncated tail', () => {
    expect(parseAppleAttestAuthDataTail(tail.subarray(0, tail.length - 1))).toBeNull();
    expect(parseAppleAttestAuthDataTail(tail.subarray(0, 40))).toBeNull();
  });

  test('rejects a tail that is not a COSE key', () => {
    expect(parseAppleAttestAuthDataTail(cborText('not a key'))).toBeNull();
    expect(parseAppleAttestAuthDataTail(cborArray([cborInt(1)]))).toBeNull();
  });

  test('rejects an extensions map with undocumented value types', () => {
    const key = buildCoseKey();
    const badVersion = buildAppleExtensions({ bundleVersion: cborInt(1) });
    const badCategory = buildAppleExtensions({ validationCategory: cborText('1') });
    const shortCategory = buildAppleExtensions({
      validationCategory: cborBytes(Buffer.from([0, 1])),
    });
    for (const extensions of [badVersion, badCategory, shortCategory]) {
      expect(parseAppleAttestAuthDataTail(Buffer.concat([key, extensions]))).toBeNull();
    }
  });

  test('accepts an unrecognized extension key without rejecting the attestation', () => {
    // A future Apple key must not refuse every attestation from that iOS
    // version; the nonce already covers the map.
    const key = buildCoseKey();
    const withFutureKey = cborMap([
      [cborText('apple_bundle_version_01'), cborText('1.0')],
      [cborText('apple_validation_category_01'), cborBytes(Buffer.from([0, 0, 0, 1]))],
      [cborText('apple_new_thing_01'), cborText('x')],
    ]);
    expect(parseAppleAttestAuthDataTail(Buffer.concat([key, withFutureKey]))).not.toBeNull();
  });

  test('rejects a duplicate extension key', () => {
    const key = buildCoseKey();
    const dup = cborMap([
      [cborText('apple_bundle_version_01'), cborText('1.0')],
      [cborText('apple_bundle_version_01'), cborText('1.0')],
    ]);
    expect(parseAppleAttestAuthDataTail(Buffer.concat([key, dup]))).toBeNull();
  });
});

describe('verifyAppleAttestation with authenticator-data extensions', () => {
  const teamId = 'WRPHYY66V6';
  const bundleId = 'com.reelreel.app.dev';
  const rpIdHash = createHash('sha256').update(`${teamId}.${bundleId}`).digest();
  const credentialId = createHash('sha256').update('device-key').digest();
  const keyId = credentialId.toString('base64');
  const challenge = 'c2VydmVyLWNoYWxsZW5nZQ';

  function attestationWith(authData: Buffer): string {
    return buildAttestation([REAL_LEAF_DER, REAL_INTERMEDIATE_DER], authData);
  }

  test('accepts the extension shape and stops at the fixed nonce', async () => {
    // The fixture certificate's nonce cannot be reproduced, so NONCE_MISMATCH
    // is the deepest a signed fixture can go; reaching it proves the tail
    // parsed instead of failing as INVALID_ATTEST_FORMAT.
    const authData = buildAuthData({
      rpIdHash,
      credentialId,
      coseKey: buildCoseKey(),
      extensions: buildAppleExtensions({}),
    });
    const result = await verifyAppleAttestation(
      attestationWith(authData),
      challenge,
      keyId,
      bundleId,
      REAL_NOW
    );
    expect(result).toEqual({ ok: false, error: 'NONCE_MISMATCH' });
  });

  test('still accepts a legacy key-only authData', async () => {
    const authData = buildAuthData({ rpIdHash, credentialId, coseKey: buildCoseKey() });
    const result = await verifyAppleAttestation(
      attestationWith(authData),
      challenge,
      keyId,
      bundleId,
      REAL_NOW
    );
    expect(result).toEqual({ ok: false, error: 'NONCE_MISMATCH' });
  });

  test('rejects trailing bytes after the extension map', async () => {
    const authData = Buffer.concat([
      buildAuthData({
        rpIdHash,
        credentialId,
        coseKey: buildCoseKey(),
        extensions: buildAppleExtensions({}),
      }),
      Buffer.from([0x00]),
    ]);
    const result = await verifyAppleAttestation(
      attestationWith(authData),
      challenge,
      keyId,
      bundleId,
      REAL_NOW
    );
    expect(result).toEqual({ ok: false, error: 'INVALID_ATTEST_FORMAT' });
  });
});

// ── Synthetic-chain conformance tests ──────────────────────────────────────

const TEST_ECDSA_SHA256_OID = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
const TEST_BASIC_CONSTRAINTS_OID = [0x55, 0x1d, 0x13];
const TEST_NONCE_OID = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x08, 0x02];

type TestKeyPair = { publicKey: KeyObject; privateKey: KeyObject };

function generateTestKeyPair(): TestKeyPair {
  return generateKeyPairSync('ec', { namedCurve: 'P-256' }) as TestKeyPair;
}

function testDerLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  if (length < 0x100) return Buffer.from([0x81, length]);
  const out = Buffer.alloc(3);
  out[0] = 0x82;
  out.writeUInt16BE(length, 1);
  return out;
}

function testDerElement(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), testDerLength(body.length), body]);
}

function testDerOid(encoded: number[]): Buffer {
  return testDerElement(0x06, Buffer.from(encoded));
}

function testDerInteger(value: number): Buffer {
  if (value === 0) return testDerElement(0x02, Buffer.from([0x00]));
  const bytes: number[] = [];
  for (let remaining = value; remaining > 0; remaining = Math.floor(remaining / 0x100)) {
    bytes.unshift(remaining & 0xff);
  }
  if ((bytes[0] & 0x80) !== 0) bytes.unshift(0x00);
  return testDerElement(0x02, Buffer.from(bytes));
}

function testDerName(commonName: string): Buffer {
  return testDerElement(
    0x30,
    testDerElement(
      0x31,
      testDerElement(
        0x30,
        testDerOid([0x55, 0x04, 0x03]),
        testDerElement(0x0c, Buffer.from(commonName, 'utf8'))
      )
    )
  );
}

function testDerUtcTime(date: Date): Buffer {
  const iso = date.toISOString();
  const value = [
    iso.slice(2, 4),
    iso.slice(5, 7),
    iso.slice(8, 10),
    iso.slice(11, 13),
    iso.slice(14, 16),
    iso.slice(17, 19),
  ].join('');
  return testDerElement(0x17, Buffer.from(`${value}Z`, 'ascii'));
}

function testExtension(oid: number[], value: Buffer): Buffer {
  return testDerElement(0x30, testDerOid(oid), testDerElement(0x04, value));
}

function testBasicConstraints(cA: boolean): Buffer {
  return testDerElement(0x30, testDerElement(0x01, Buffer.from([cA ? 0xff : 0x00])));
}

function buildTestCertificate(opts: {
  serial: number;
  subject: string;
  issuer: string;
  subjectPublicKey: KeyObject;
  issuerPrivateKey: KeyObject;
  notBefore: Date;
  notAfter: Date;
  extensions: Buffer[];
}): Buffer {
  const spki = opts.subjectPublicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const algorithm = testDerElement(0x30, testDerOid(TEST_ECDSA_SHA256_OID));
  const tbsFields = [
    testDerElement(0xa0, testDerInteger(2)),
    testDerInteger(opts.serial),
    algorithm,
    testDerName(opts.issuer),
    testDerElement(0x30, testDerUtcTime(opts.notBefore), testDerUtcTime(opts.notAfter)),
    testDerName(opts.subject),
    spki,
  ];
  if (opts.extensions.length > 0) {
    tbsFields.push(testDerElement(0xa3, testDerElement(0x30, ...opts.extensions)));
  }
  const tbs = testDerElement(0x30, ...tbsFields);
  const signature = createSign('sha256').update(tbs).sign(opts.issuerPrivateKey);
  return testDerElement(
    0x30,
    tbs,
    algorithm,
    testDerElement(0x03, Buffer.concat([Buffer.from([0x00]), signature]))
  );
}

function testKeyPoint(publicKey: KeyObject): Buffer {
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string; y?: string };
  if (!jwk.x || !jwk.y) throw new Error('missing EC coordinates');
  return Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]);
}

function testCoseKeyForPoint(point: Buffer): Buffer {
  return cborMap([
    [cborInt(1), cborInt(2)],
    [cborInt(-1), cborInt(1)],
    [cborInt(-2), cborBytes(point.subarray(1, 33))],
    [cborInt(-3), cborBytes(point.subarray(33, 65))],
  ]);
}

describe('verifyAppleAttestation conformance', () => {
  const teamId = 'WRPHYY66V6';
  const bundleId = 'com.reelreel.app.dev';
  const rpIdHash = createHash('sha256').update(`${teamId}.${bundleId}`).digest();
  const challenge = 'c2VydmVyLWNoYWxsZW5nZQ';
  const clientDataHash = appAttestClientDataHash(challenge);
  const now = new Date('2026-07-09T12:00:00Z');
  const validFrom = new Date('2026-07-08T00:00:00Z');
  const validTo = new Date('2026-07-10T00:00:00Z');
  const expiredFrom = new Date('2026-06-01T00:00:00Z');
  const expiredTo = new Date('2026-06-02T00:00:00Z');
  const futureFrom = new Date('2026-07-20T00:00:00Z');
  const futureTo = new Date('2026-07-21T00:00:00Z');

  const rootKey = generateTestKeyPair();
  const intermediateKey = generateTestKeyPair();
  const subrootKey = generateTestKeyPair();
  const leafKey = generateTestKeyPair();
  const otherKey = generateTestKeyPair();
  const p384LeafKey = generateKeyPairSync('ec', { namedCurve: 'P-384' }) as TestKeyPair;

  const leafPoint = testKeyPoint(leafKey.publicKey);
  const leafKeyId = createHash('sha256').update(leafPoint).digest();

  const rootDer = buildTestCertificate({
    serial: 1,
    subject: 'Test Root',
    issuer: 'Test Root',
    subjectPublicKey: rootKey.publicKey,
    issuerPrivateKey: rootKey.privateKey,
    notBefore: validFrom,
    notAfter: validTo,
    extensions: [testExtension(TEST_BASIC_CONSTRAINTS_OID, testBasicConstraints(true))],
  });
  const rootSha256 = createHash('sha256').update(rootDer).digest('hex');

  function issueIntermediate(opts?: {
    keyPair?: TestKeyPair;
    issuerKeyPair?: TestKeyPair;
    issuer?: string;
    subject?: string;
    notBefore?: Date;
    notAfter?: Date;
    extensions?: Buffer[];
    serial?: number;
  }): Buffer {
    const keyPair = opts?.keyPair ?? intermediateKey;
    const issuerKeyPair = opts?.issuerKeyPair ?? rootKey;
    return buildTestCertificate({
      serial: opts?.serial ?? 2,
      subject: opts?.subject ?? 'Test Intermediate',
      issuer: opts?.issuer ?? 'Test Root',
      subjectPublicKey: keyPair.publicKey,
      issuerPrivateKey: issuerKeyPair.privateKey,
      notBefore: opts?.notBefore ?? validFrom,
      notAfter: opts?.notAfter ?? validTo,
      extensions: opts?.extensions ?? [
        testExtension(TEST_BASIC_CONSTRAINTS_OID, testBasicConstraints(true)),
      ],
    });
  }

  const intermediateDer = issueIntermediate();

  function issueLeaf(opts: {
    authData: Buffer;
    serial: number;
    keyPair?: TestKeyPair;
    issuerKeyPair?: TestKeyPair;
    issuer?: string;
    notBefore?: Date;
    notAfter?: Date;
    extensions?: Buffer[];
  }): Buffer {
    const nonce = createHash('sha256')
      .update(Buffer.concat([opts.authData, clientDataHash]))
      .digest();
    const extensions = opts.extensions ?? [
      testExtension(TEST_NONCE_OID, nonceExtensionValue(nonce)),
    ];
    return buildTestCertificate({
      serial: opts.serial,
      subject: 'Test Leaf',
      issuer: opts.issuer ?? 'Test Intermediate',
      subjectPublicKey: (opts.keyPair ?? leafKey).publicKey,
      issuerPrivateKey: (opts.issuerKeyPair ?? intermediateKey).privateKey,
      notBefore: opts.notBefore ?? validFrom,
      notAfter: opts.notAfter ?? validTo,
      extensions,
    });
  }

  function validAuthData(opts?: {
    credentialId?: Buffer;
    credentialIdLength?: number;
    coseKey?: Buffer;
    signCount?: number;
  }): Buffer {
    return buildAuthData({
      rpIdHash,
      credentialId: opts?.credentialId ?? leafKeyId,
      credentialIdLength: opts?.credentialIdLength,
      coseKey: opts?.coseKey ?? testCoseKeyForPoint(leafPoint),
      signCount: opts?.signCount,
    });
  }

  function attestationFor(leaf: Buffer, intermediate: Buffer, authData: Buffer, third?: Buffer) {
    return buildAttestation(third ? [leaf, intermediate, third] : [leaf, intermediate], authData);
  }

  function validAttestationParts(serial: number) {
    const authData = validAuthData();
    const leaf = issueLeaf({ authData, serial });
    return { authData, leaf, keyId: leafKeyId.toString('base64') };
  }

  let verifier!: typeof NativeAdmissionApple;

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@kilocode/uts-contracts', () => ({
        ...jest.requireActual<Record<string, unknown>>('@kilocode/uts-contracts'),
        APPLE_APP_ATTEST_ROOT: Buffer.from(rootDer),
        APPLE_APP_ATTEST_ROOT_SHA256: rootSha256,
      }));
      verifier = await import('./native-admission-apple');
    });
  });

  test('verifies a valid end-to-end attestation', async () => {
    const { authData, leaf, keyId } = validAttestationParts(10);
    const result = await verifier.verifyAppleAttestation(
      attestationFor(leaf, intermediateDer, authData),
      challenge,
      keyId,
      bundleId,
      now
    );
    expect(result).toEqual({
      ok: true,
      credentialId: leafKeyId,
      publicKeySpkiBase64: leafKey.publicKey
        .export({ type: 'spki', format: 'der' })
        .toString('base64'),
    });
  });

  test('rejects duplicate keys in the top-level attestation map', async () => {
    const { authData, leaf, keyId } = validAttestationParts(11);
    const attStmt = cborMap([
      [cborText('x5c'), cborArray([cborBytes(leaf), cborBytes(intermediateDer)])],
    ]);
    const object = cborMap([
      [cborText('fmt'), cborText('apple-appattest')],
      [cborText('fmt'), cborText('apple-appattest')],
      [cborText('attStmt'), attStmt],
      [cborText('authData'), cborBytes(authData)],
    ]);
    const result = await verifier.verifyAppleAttestation(
      object.toString('base64'),
      challenge,
      keyId,
      bundleId,
      now
    );
    expect(result).toEqual({ ok: false, error: 'INVALID_ATTEST_FORMAT' });
  });

  test('rejects duplicate keys in the nested attStmt map', async () => {
    const { authData, leaf, keyId } = validAttestationParts(12);
    const x5c = cborArray([cborBytes(leaf), cborBytes(intermediateDer)]);
    const attStmt = cborMap([
      [cborText('x5c'), x5c],
      [cborText('x5c'), x5c],
    ]);
    const object = cborMap([
      [cborText('fmt'), cborText('apple-appattest')],
      [cborText('attStmt'), attStmt],
      [cborText('authData'), cborBytes(authData)],
    ]);
    const result = await verifier.verifyAppleAttestation(
      object.toString('base64'),
      challenge,
      keyId,
      bundleId,
      now
    );
    expect(result).toEqual({ ok: false, error: 'INVALID_ATTEST_FORMAT' });
  });

  test('rejects duplicate keys in the assertion map', async () => {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(1);
    const authData = Buffer.concat([rpIdHash, Buffer.from([0x00]), counter]);
    const nonce = createHash('sha256')
      .update(Buffer.concat([authData, clientDataHash]))
      .digest();
    const signature = createSign('sha256').update(nonce).sign(leafKey.privateKey);
    const assertion = cborMap([
      [cborText('signature'), cborBytes(signature)],
      [cborText('signature'), cborBytes(signature)],
      [cborText('authenticatorData'), cborBytes(authData)],
    ]).toString('base64');
    const publicKeySpkiBase64 = leafKey.publicKey
      .export({ type: 'spki', format: 'der' })
      .toString('base64');
    const result = await verifyAppleAssertion(clientDataHash, assertion, publicKeySpkiBase64);
    expect(result).toEqual({ ok: false, error: 'INVALID_ASSERTION' });
  });

  test('rejects expired and not-yet-valid leaf certificates', async () => {
    for (const [notBefore, notAfter, serial] of [
      [expiredFrom, expiredTo, 13],
      [futureFrom, futureTo, 14],
    ] as const) {
      const authData = validAuthData();
      const leaf = issueLeaf({ authData, serial: serial + 20, notBefore, notAfter });
      const result = await verifier.verifyAppleAttestation(
        attestationFor(leaf, intermediateDer, authData),
        challenge,
        leafKeyId.toString('base64'),
        bundleId,
        now
      );
      expect(result).toEqual({ ok: false, error: 'CERT_CHAIN_INVALID' });
    }
  });

  test('rejects expired and not-yet-valid intermediate certificates', async () => {
    for (const [notBefore, notAfter, serial] of [
      [expiredFrom, expiredTo, 3],
      [futureFrom, futureTo, 4],
    ] as const) {
      const intermediate = issueIntermediate({ serial, notBefore, notAfter });
      const { authData, leaf, keyId } = validAttestationParts(serial + 20);
      const result = await verifier.verifyAppleAttestation(
        attestationFor(leaf, intermediate, authData),
        challenge,
        keyId,
        bundleId,
        now
      );
      expect(result).toEqual({ ok: false, error: 'CERT_CHAIN_INVALID' });
    }
  });

  test('rejects an intermediate without CA basic constraints', async () => {
    for (const extensions of [
      [],
      [testExtension(TEST_BASIC_CONSTRAINTS_OID, testBasicConstraints(false))],
    ]) {
      const intermediate = issueIntermediate({ serial: 5, extensions });
      const { authData, leaf, keyId } = validAttestationParts(25);
      const result = await verifier.verifyAppleAttestation(
        attestationFor(leaf, intermediate, authData),
        challenge,
        keyId,
        bundleId,
        now
      );
      expect(result).toEqual({ ok: false, error: 'CERT_CHAIN_INVALID' });
    }
  });

  test('rejects a three-certificate chain not ending at the pinned root', async () => {
    const subroot = buildTestCertificate({
      serial: 6,
      subject: 'Test Subroot',
      issuer: 'Test Root',
      subjectPublicKey: subrootKey.publicKey,
      issuerPrivateKey: rootKey.privateKey,
      notBefore: validFrom,
      notAfter: validTo,
      extensions: [testExtension(TEST_BASIC_CONSTRAINTS_OID, testBasicConstraints(true))],
    });
    const intermediate = issueIntermediate({
      serial: 7,
      issuer: 'Test Subroot',
      issuerKeyPair: subrootKey,
    });
    const { authData, leaf, keyId } = validAttestationParts(27);
    const result = await verifier.verifyAppleAttestation(
      attestationFor(leaf, intermediate, authData, subroot),
      challenge,
      keyId,
      bundleId,
      now
    );
    expect(result).toEqual({ ok: false, error: 'CERT_CHAIN_INVALID' });
  });

  test('rejects a non-zero attestation sign counter', async () => {
    const authData = validAuthData({ signCount: 1 });
    const leaf = issueLeaf({ authData, serial: 28 });
    const result = await verifier.verifyAppleAttestation(
      attestationFor(leaf, intermediateDer, authData),
      challenge,
      leafKeyId.toString('base64'),
      bundleId,
      now
    );
    expect(result).toEqual({ ok: false, error: 'INVALID_ATTEST_FORMAT' });
  });

  test('rejects a credential ID length other than 32', async () => {
    const credentialId = Buffer.alloc(31, 0x11);
    const authData = validAuthData({ credentialId });
    const leaf = issueLeaf({ authData, serial: 29 });
    const result = await verifier.verifyAppleAttestation(
      attestationFor(leaf, intermediateDer, authData),
      challenge,
      credentialId.toString('base64'),
      bundleId,
      now
    );
    expect(result).toEqual({ ok: false, error: 'INVALID_ATTEST_FORMAT' });
  });

  test('rejects a credential ID that extends past authData', async () => {
    const authData = buildAuthData({
      rpIdHash,
      credentialId: Buffer.alloc(0),
      credentialIdLength: 32,
      coseKey: Buffer.alloc(0),
    });
    const leaf = issueLeaf({ authData, serial: 30 });
    const result = await verifier.verifyAppleAttestation(
      attestationFor(leaf, intermediateDer, authData),
      challenge,
      Buffer.alloc(32, 0x11).toString('base64'),
      bundleId,
      now
    );
    expect(result).toEqual({ ok: false, error: 'INVALID_ATTEST_FORMAT' });
  });

  test('rejects a keyId that is not the SHA-256 of the leaf certificate key', async () => {
    const credentialId = Buffer.alloc(32, 0x11);
    const authData = validAuthData({ credentialId });
    const leaf = issueLeaf({ authData, serial: 31 });
    const result = await verifier.verifyAppleAttestation(
      attestationFor(leaf, intermediateDer, authData),
      challenge,
      credentialId.toString('base64'),
      bundleId,
      now
    );
    expect(result).toEqual({ ok: false, error: 'KEY_ID_MISMATCH' });
  });

  test('rejects a COSE key that differs from the leaf certificate key', async () => {
    const otherPoint = testKeyPoint(otherKey.publicKey);
    const authData = validAuthData({ coseKey: testCoseKeyForPoint(otherPoint) });
    const leaf = issueLeaf({ authData, serial: 32 });
    const result = await verifier.verifyAppleAttestation(
      attestationFor(leaf, intermediateDer, authData),
      challenge,
      leafKeyId.toString('base64'),
      bundleId,
      now
    );
    expect(result).toEqual({ ok: false, error: 'KEY_ID_MISMATCH' });
  });

  test('rejects a leaf certificate key that is not an uncompressed P-256 point', async () => {
    const authData = validAuthData();
    const leaf = issueLeaf({ authData, serial: 33, keyPair: p384LeafKey });
    const result = await verifier.verifyAppleAttestation(
      attestationFor(leaf, intermediateDer, authData),
      challenge,
      leafKeyId.toString('base64'),
      bundleId,
      now
    );
    expect(result).toEqual({ ok: false, error: 'CERT_CHAIN_INVALID' });
  });

  test('rejects a certificate carrying more than one nonce extension', () => {
    const nonceExtension = testExtension(
      TEST_NONCE_OID,
      nonceExtensionValue(Buffer.alloc(32, 0xab))
    );
    const cert = buildTestCertificate({
      serial: 34,
      subject: 'Duplicate Nonce',
      issuer: 'Test Intermediate',
      subjectPublicKey: leafKey.publicKey,
      issuerPrivateKey: intermediateKey.privateKey,
      notBefore: validFrom,
      notAfter: validTo,
      extensions: [nonceExtension, nonceExtension],
    });
    expect(extractAppleAttestNonce(cert)).toBeNull();
  });
});

// ── Assertion verification ─────────────────────────────────────────────────

describe('verifyAppleAssertion', () => {
  const challenge = 'c2VydmVyLWNoYWxsZW5nZQ';
  const clientDataHash = appAttestClientDataHash(challenge);
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKeySpkiBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

  /** rpIdHash(32) + flags(1) + signCount(4), the assertion authenticator data. */
  function assertionAuthData(signCount: number, rpIdHash?: Buffer): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(signCount);
    const expectedRpIdHash = createHash('sha256')
      .update('WRPHYY66V6.com.reelreel.app.dev')
      .digest();
    return Buffer.concat([rpIdHash ?? expectedRpIdHash, Buffer.from([0x00]), counter]);
  }

  function assertionWith(authenticatorData: Buffer, signedMessage: Buffer): string {
    const signature = createSign('sha256').update(signedMessage).sign(privateKey);
    return cborMap([
      [cborText('signature'), cborBytes(signature)],
      [cborText('authenticatorData'), cborBytes(authenticatorData)],
    ]).toString('base64');
  }

  test('accepts a signature over nonce, as the Secure Enclave produces it', async () => {
    // DCAppAttestService signs nonce = SHA256(authenticatorData || clientDataHash)
    // with ECDSA-SHA256, so the signed digest is SHA256(nonce).
    const authenticatorData = assertionAuthData(7);
    const nonce = createHash('sha256')
      .update(Buffer.concat([authenticatorData, clientDataHash]))
      .digest();

    const result = await verifyAppleAssertion(
      clientDataHash,
      assertionWith(authenticatorData, nonce),
      publicKeySpkiBase64
    );

    expect(result).toEqual({ ok: true, signCount: 7 });
  });

  test('rejects a signature over the unhashed authenticatorData || clientDataHash', async () => {
    // Regression: the verifier hashed the concatenation only once, so every real
    // assertion failed with INVALID_ASSERTION and returning iOS sign-ins got 403.
    const authenticatorData = assertionAuthData(7);

    const result = await verifyAppleAssertion(
      clientDataHash,
      assertionWith(authenticatorData, Buffer.concat([authenticatorData, clientDataHash])),
      publicKeySpkiBase64
    );

    expect(result).toEqual({ ok: false, error: 'INVALID_ASSERTION' });
  });

  test('rejects an assertion bound to a different challenge', async () => {
    const authenticatorData = assertionAuthData(7);
    const otherNonce = createHash('sha256')
      .update(Buffer.concat([authenticatorData, appAttestClientDataHash('other-challenge')]))
      .digest();

    const result = await verifyAppleAssertion(
      clientDataHash,
      assertionWith(authenticatorData, otherNonce),
      publicKeySpkiBase64
    );

    expect(result).toEqual({ ok: false, error: 'INVALID_ASSERTION' });
  });

  test('rejects a correctly signed assertion bound to a different RP ID', async () => {
    // A signature from the stored key over another app's authenticator data
    // must not verify here: the assertion carries the attestation RP binding.
    const authenticatorData = assertionAuthData(7, Buffer.alloc(32, 0x11));
    const nonce = createHash('sha256')
      .update(Buffer.concat([authenticatorData, clientDataHash]))
      .digest();

    const result = await verifyAppleAssertion(
      clientDataHash,
      assertionWith(authenticatorData, nonce),
      publicKeySpkiBase64
    );

    expect(result).toEqual({ ok: false, error: 'INVALID_ASSERTION' });
  });

  test('rejects a string that is not base64-encoded CBOR', async () => {
    // `Buffer.from(..., 'base64')` never throws; the garbage bytes it yields
    // are refused by the CBOR decoder.
    const result = await verifyAppleAssertion(
      clientDataHash,
      'not base64 or cbor',
      publicKeySpkiBase64
    );
    expect(result).toEqual({ ok: false, error: 'INVALID_ASSERTION' });
  });
});

// ── Nonce extension parsing ────────────────────────────────────────────────

describe('extractAppleAttestNonce', () => {
  test('extracts the nested nonce from the real Apple credential certificate', () => {
    expect(extractAppleAttestNonce(REAL_LEAF_DER)).toEqual(REAL_LEAF_NONCE);
  });

  test('returns null when the certificate carries no nonce extension', () => {
    // Apple's root CA is a real certificate without the App Attest extension.
    expect(extractAppleAttestNonce(REAL_ROOT_DER)).toBeNull();
  });

  test('returns null when the input is not a certificate', () => {
    expect(extractAppleAttestNonce(Buffer.from([0x30, 0x00]))).toBeNull();
    expect(extractAppleAttestNonce(Buffer.alloc(64, 0xab))).toBeNull();
  });

  test('returns null for a nonce-shaped byte run outside the extension', () => {
    // The OID bytes appear verbatim, but there is no X.509 structure around
    // them, so an OID-scanning parser would match and this one must not.
    const nonce = Buffer.alloc(32, 0xab);
    const oidBytes = Buffer.from([
      0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x08, 0x02,
    ]);
    expect(
      extractAppleAttestNonce(Buffer.concat([oidBytes, nonceExtensionValue(nonce)]))
    ).toBeNull();
  });
});

/** `SEQUENCE { [1] EXPLICIT OCTET STRING nonce }` — the value Apple emits. */
function nonceExtensionValue(nonce: Buffer): Buffer {
  const octet = Buffer.concat([Buffer.from([0x04, nonce.length]), nonce]);
  const tagged = Buffer.concat([Buffer.from([0xa1, octet.length]), octet]);
  return Buffer.concat([Buffer.from([0x30, tagged.length]), tagged]);
}

describe('parseAppleAttestNonceExtension', () => {
  test('extracts the nested nonce', () => {
    const nonce = Buffer.alloc(32, 0xab);
    expect(parseAppleAttestNonceExtension(nonceExtensionValue(nonce))).toEqual(nonce);
  });

  test('returns null when the [1] EXPLICIT context tag is missing', () => {
    // SEQUENCE { OCTET STRING nonce } without the [1] wrapper.
    const nonce = Buffer.alloc(32, 0xcd);
    const octet = Buffer.concat([Buffer.from([0x04, nonce.length]), nonce]);
    const seq = Buffer.concat([Buffer.from([0x30, octet.length]), octet]);
    expect(parseAppleAttestNonceExtension(seq)).toBeNull();
  });

  test('returns null when the [1] tag is primitive instead of constructed', () => {
    const nonce = Buffer.alloc(32, 0xab);
    const octet = Buffer.concat([Buffer.from([0x04, nonce.length]), nonce]);
    const seq = Buffer.concat([
      Buffer.from([0x30, octet.length + 2]),
      Buffer.from([0x81, octet.length]),
      octet,
    ]);
    expect(parseAppleAttestNonceExtension(seq)).toBeNull();
  });

  test('returns null when the outer sequence holds a second element', () => {
    const nonce = Buffer.alloc(32, 0xab);
    const octet = Buffer.concat([Buffer.from([0x04, nonce.length]), nonce]);
    const tagged = Buffer.concat([Buffer.from([0xa1, octet.length]), octet]);
    const seq = Buffer.concat([
      Buffer.from([0x30, tagged.length + 2]),
      tagged,
      Buffer.from([0x05, 0x00]),
    ]);
    expect(parseAppleAttestNonceExtension(seq)).toBeNull();
  });

  test('returns null when bytes trail the outer sequence', () => {
    const value = nonceExtensionValue(Buffer.alloc(32, 0xab));
    expect(
      parseAppleAttestNonceExtension(Buffer.concat([value, Buffer.from([0x05, 0x00])]))
    ).toBeNull();
  });

  test('returns null for a non-DER long-form length encoding', () => {
    const nonce = Buffer.alloc(32, 0xab);
    const octet = Buffer.concat([Buffer.from([0x04, nonce.length]), nonce]);
    const tagged = Buffer.concat([Buffer.from([0xa1, octet.length]), octet]);
    // Same structure with the outer SEQUENCE length in non-minimal long form.
    const seq = Buffer.concat([Buffer.from([0x30, 0x81, tagged.length]), tagged]);
    expect(parseAppleAttestNonceExtension(seq)).toBeNull();
  });

  test('returns null for a truncated length', () => {
    // The outer SEQUENCE claims more bytes than the buffer holds.
    expect(
      parseAppleAttestNonceExtension(Buffer.from([0x30, 0x1c, 0xa1, 0x1a, 0x04, 0x18]))
    ).toBeNull();
  });
});

describe('@peculiar/asn1 dependencies', () => {
  test('pins the coupled schema and x509 packages to 3.1.0', () => {
    const requireFromHere = createRequire(__filename);
    const manifest = requireFromHere('../../../package.json') as {
      dependencies: Record<string, string>;
    };

    expect(manifest.dependencies['@peculiar/asn1-schema']).toBe('3.1.0');
    expect(manifest.dependencies['@peculiar/asn1-x509']).toBe('3.1.0');
  });
});
