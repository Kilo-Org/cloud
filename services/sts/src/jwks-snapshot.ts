import { MlDsa87PublicJwkSchema, type ACCESS_TOKEN_ALGORITHMS } from '@kilocode/sts-contracts';
import { CompactSign, compactVerify, decodeProtectedHeader, importJWK } from 'jose';
import { z } from 'zod';
import { PublicTokenJwkSchema, type TokenJwk } from './tokens/key-ring';

/** The public, signed copy of the service-token key set. */
export const JWKS_SNAPSHOT_PATH = '/.well-known/jwks-snapshot';

/** The JWS `typ` every snapshot carries. */
export const JWKS_SNAPSHOT_TYPE = 'sts-jwks-snapshot+jws';

/** Maximum age of every signed snapshot, counted from the start of the issuer's JWKS read. */
export const JWKS_SNAPSHOT_LIFETIME_MS = 280_000;

export type JwksSnapshotAlgorithm = (typeof ACCESS_TOKEN_ALGORITHMS)[number];

const ED25519_PUBLIC_PIN = /^[A-Za-z0-9_-]{43}$/;
const ML_DSA_87_PUBLIC_PIN = MlDsa87PublicJwkSchema.shape.pub;
const MAX_SNAPSHOT_PINS = 2;

export type JwksSnapshotPin = { alg: 'EdDSA'; x: string } | { alg: 'ML-DSA-87'; pub: string };

/**
 * Parses one or two snapshot public key pins (Ed25519 `x` or ML-DSA-87 `pub`). Accepts either
 * comma-separated pins in `raw` (Ed25519+Ed25519 or Ed25519+ML-DSA-87) or a second separate var
 * `next` (needed for ML-DSA-87 → ML-DSA-87 rotation so each Worker var stays under Cloudflare's
 * 5,120-byte plain-text var limit). Rejects empty segments and duplicate pins.
 */
export function parseJwksSnapshotPins(raw: string, next?: string): JwksSnapshotPin[] | null {
  const sources = next !== undefined && next !== '' ? [raw, next] : [raw];
  const parts: string[] = [];
  for (const source of sources) {
    const segments = source.split(',').map(part => part.trim());
    if (segments.some(part => part.length === 0)) return null;
    parts.push(...segments);
  }
  if (parts.length === 0 || parts.length > MAX_SNAPSHOT_PINS) return null;
  if (new Set(parts).size !== parts.length) return null;
  const pins: JwksSnapshotPin[] = [];
  for (const part of parts) {
    if (ED25519_PUBLIC_PIN.test(part)) {
      pins.push({ alg: 'EdDSA', x: part });
    } else if (ML_DSA_87_PUBLIC_PIN.safeParse(part).success) {
      pins.push({ alg: 'ML-DSA-87', pub: part });
    } else {
      return null;
    }
  }
  return pins;
}

export async function importJwksSnapshotPin(pin: JwksSnapshotPin): Promise<CryptoKey> {
  const key =
    pin.alg === 'EdDSA'
      ? await importJWK({ kty: 'OKP', crv: 'Ed25519', x: pin.x }, 'EdDSA')
      : await importJWK({ kty: 'AKP', alg: 'ML-DSA-87', pub: pin.pub }, 'ML-DSA-87');
  if (!(key instanceof CryptoKey)) {
    throw new Error('snapshot pin did not import as a CryptoKey');
  }
  return key;
}

export function snapshotAlgorithmOf(key: CryptoKey): JwksSnapshotAlgorithm | null {
  if (key.algorithm.name === 'ML-DSA-87') return 'ML-DSA-87';
  if (key.algorithm.name === 'Ed25519') return 'EdDSA';
  return null;
}

const utf8 = new TextEncoder();

/** The JSON payload of a snapshot, all times in Unix milliseconds. */
export type JwksSnapshotPayload = {
  issuer: string;
  key_version: string;
  issued_at: number;
  expires_at: number;
  jwks: { keys: readonly TokenJwk[] };
};

const JwksSnapshotPayloadSchema = z.strictObject({
  issuer: z.string().min(1),
  key_version: z.string().min(1),
  issued_at: z.number().int().positive(),
  expires_at: z.number().int().positive(),
  jwks: z.strictObject({ keys: z.array(PublicTokenJwkSchema) }),
});

/**
 * Signs `keys` as a compact JWS (`EdDSA` or `ML-DSA-87`, derived from `signingKey`), with `typ`
 * `sts-jwks-snapshot+jws` and protected `kid` equal to `keyVersion`. `issued_at` is fixed by the
 * caller before it reads the keys, and `expires_at` is `JWKS_SNAPSHOT_LIFETIME_MS` later.
 */
export async function signJwksSnapshot(input: {
  issuer: string;
  keyVersion: string;
  issuedAt: number;
  keys: readonly TokenJwk[];
  signingKey: CryptoKey;
}): Promise<string | null> {
  const alg = snapshotAlgorithmOf(input.signingKey);
  if (alg === null) return null;
  const payload: JwksSnapshotPayload = {
    issuer: input.issuer,
    key_version: input.keyVersion,
    issued_at: input.issuedAt,
    expires_at: input.issuedAt + JWKS_SNAPSHOT_LIFETIME_MS,
    jwks: { keys: input.keys },
  };
  try {
    return await new CompactSign(utf8.encode(JSON.stringify(payload)))
      .setProtectedHeader({
        alg,
        typ: JWKS_SNAPSHOT_TYPE,
        kid: input.keyVersion,
      })
      .sign(input.signingKey);
  } catch {
    return null;
  }
}

/**
 * Verifies a signed JWKS snapshot against 1 or 2 pinned public keys (EdDSA and/or ML-DSA-87),
 * supporting zero-downtime key and algorithm rotation.
 */
export async function verifyJwksSnapshot(
  jws: string,
  pins: readonly JwksSnapshotPin[],
  expected: { issuer: string; nowMs?: number; clockSkewMs?: number }
): Promise<{ ok: true; alg: JwksSnapshotAlgorithm; payload: JwksSnapshotPayload } | { ok: false }> {
  let header: { alg?: unknown; typ?: unknown; kid?: unknown };
  try {
    header = decodeProtectedHeader(jws);
  } catch {
    return { ok: false };
  }
  if (
    header.typ !== JWKS_SNAPSHOT_TYPE ||
    (header.alg !== 'EdDSA' && header.alg !== 'ML-DSA-87') ||
    typeof header.kid !== 'string' ||
    header.kid.length === 0
  ) {
    return { ok: false };
  }
  const alg: JwksSnapshotAlgorithm = header.alg;
  const matchingPins = pins.filter(pin => pin.alg === alg);
  if (matchingPins.length === 0) return { ok: false };

  let verifiedBytes: Uint8Array | null = null;
  for (const pin of matchingPins) {
    try {
      const key = await importJwksSnapshotPin(pin);
      const { payload } = await compactVerify(jws, key, { algorithms: [alg] });
      verifiedBytes = payload;
      break;
    } catch {
      continue;
    }
  }
  if (verifiedBytes === null) return { ok: false };

  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(new TextDecoder().decode(verifiedBytes));
  } catch {
    return { ok: false };
  }
  const parsed = JwksSnapshotPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) return { ok: false };
  const payload = parsed.data;
  const nowMs = expected.nowMs ?? Date.now();
  const skewMs = expected.clockSkewMs ?? 60_000;
  if (
    payload.issuer !== expected.issuer ||
    payload.key_version !== header.kid ||
    payload.issued_at > nowMs + skewMs ||
    payload.expires_at <= payload.issued_at ||
    payload.expires_at <= nowMs ||
    payload.expires_at - payload.issued_at > JWKS_SNAPSHOT_LIFETIME_MS
  ) {
    return { ok: false };
  }
  return { ok: true, alg, payload };
}
