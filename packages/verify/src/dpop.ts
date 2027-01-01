import {
  Base64Url32Schema,
  Base64Url48Schema,
  DPOP_ALGORITHMS,
  DpopJktSchema,
  TOKEN_CLOCK_SKEW_SECONDS,
  isPublicJwk,
} from '@kilocode/sts-contracts';
import { base64url } from 'jose';
import { z } from 'zod';
import { decodeJws, hasJwsExtension } from './jws';

/**
 * RFC 9449 Demonstrating Proof of Possession (DPoP) proof verification using WebCrypto only, so
 * Cloudflare Workers, Node, and browsers share one implementation.
 *
 * Supports both authorization/token-endpoint proof checks (`verifyDpopProof`, RFC 9449 §4.3) and
 * resource-server proof checks (`verifyResourceDpopProof`, RFC 9449 §7.1 with `cnf.jkt` + `ath`).
 */

export { DPOP_ALGORITHMS };
export const DPOP_HEADER_TYPE = 'dpop+jwt';
export const DPOP_MAX_PROOF_LENGTH = 4096;
export const DPOP_REPLAY_LIFETIME_SECONDS = TOKEN_CLOCK_SKEW_SECONDS * 2 + 1;

export type DpopFailureReason =
  | 'dpop_required'
  | 'dpop_unbound_token'
  | 'dpop_missing'
  | 'dpop_invalid'
  | 'dpop_jkt_mismatch'
  | 'dpop_ath_mismatch'
  | 'dpop_htm_mismatch'
  | 'dpop_htu_mismatch'
  | 'dpop_iat'
  | 'dpop_replayed'
  | 'dpop_replay_capacity';

type DpopReplayFunction = (jti: string, iat: number, jkt?: string) => boolean | Promise<boolean>;

/** Why a DPoP `(jkt, jti)` was refused, or that it was recorded. */
export type DpopReplayDecision = 'accepted' | 'replayed' | 'capacity';

/**
 * Single-use `jti` replay guard for DPoP proofs (RFC 9449 §11.1), scoped per `(jkt, jti)`.
 * Returns `true` when `(jkt, jti)` was fresh and recorded, or `false` when already seen inside
 * its validity window. A guard may also expose `decide` to report capacity separately from a
 * replay.
 */
export type DpopReplayCheck = DpopReplayFunction & {
  decide?(jti: string, iat: number, jkt?: string): DpopReplayDecision | Promise<DpopReplayDecision>;
};

/** A replay check that also reports capacity separately from a replay. */
export type DpopReplayCache = DpopReplayFunction & {
  decide(jti: string, iat: number, jkt?: string): DpopReplayDecision | Promise<DpopReplayDecision>;
};

export type DpopReplayCacheOptions = {
  maxEntries?: number;
  maxEntriesPerKey?: number;
};

/**
 * Bounded, per-isolate DPoP `(jkt, jti)` replay cache covering the ±`TOKEN_CLOCK_SKEW_SECONDS`
 * proof validity window. An unexpired entry is never evicted: at capacity the cache refuses new
 * proofs, because evicting one would accept its replay. Each key is additionally capped at
 * `maxEntriesPerKey` live entries so a single key cannot exhaust the shared cache. Because Workers
 * run multiple isolates, callers requiring deployment-wide single-use guarantees should pass a
 * shared `dpopReplay` store or enforce RFC 9449 §8 server nonces.
 */
export const DEFAULT_DPOP_REPLAY_MAX_ENTRIES = 50_000;
export const DEFAULT_DPOP_REPLAY_MAX_ENTRIES_PER_KEY = 1_000;

const MISSING_JKT_BUCKET = Symbol('missing-jkt');

export function createDpopReplayCache(
  maxEntries = DEFAULT_DPOP_REPLAY_MAX_ENTRIES,
  maxEntriesPerKey = Math.min(maxEntries, DEFAULT_DPOP_REPLAY_MAX_ENTRIES_PER_KEY)
): DpopReplayCache {
  const seen = new Map<string, { expiresAt: number; bucket: string | symbol }>();
  const perKeyCounts = new Map<string | symbol, number>();
  const decrementBucket = (bucket: string | symbol) => {
    const next = (perKeyCounts.get(bucket) ?? 0) - 1;
    if (next > 0) perKeyCounts.set(bucket, next);
    else perKeyCounts.delete(bucket);
  };
  const decide = (jti: string, _iat: number, jkt?: string): DpopReplayDecision => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const bucket = jkt ?? MISSING_JKT_BUCKET;
    const entryKey = jkt !== undefined ? `${jkt}.${jti}` : jti;
    const existing = seen.get(entryKey);
    if (existing !== undefined) {
      if (existing.expiresAt > nowSeconds) return 'replayed';
      // Delete before re-inserting so Map insertion order stays strictly monotonic with expiry.
      seen.delete(entryKey);
      decrementBucket(existing.bucket);
    }
    for (const [key, entry] of seen) {
      if (entry.expiresAt > nowSeconds) break;
      seen.delete(key);
      decrementBucket(entry.bucket);
    }
    if (seen.size >= maxEntries) return 'capacity';
    if ((perKeyCounts.get(bucket) ?? 0) >= maxEntriesPerKey) return 'capacity';
    // Every accepted proof satisfies |nowSeconds - iat| <= TOKEN_CLOCK_SKEW_SECONDS, so
    // `nowSeconds + DPOP_REPLAY_LIFETIME_SECONDS` covers the full inclusive ±skew window
    // while keeping Map insertion order strictly monotonic with expiry.
    const expiresAt = nowSeconds + DPOP_REPLAY_LIFETIME_SECONDS;
    seen.set(entryKey, { expiresAt, bucket });
    perKeyCounts.set(bucket, (perKeyCounts.get(bucket) ?? 0) + 1);
    return 'accepted';
  };
  return Object.assign(
    (jti: string, iat: number, jkt?: string): boolean => decide(jti, iat, jkt) === 'accepted',
    { decide }
  );
}

export type DpopRequestInput = {
  /** Value of the HTTP `DPoP` request header, or null when absent. */
  proof: string | null;
  /** HTTP method of the incoming request (e.g. `GET`, `POST`). */
  method: string;
  /** Full target URL of the incoming request (query and fragment are stripped per RFC 9449 §4.3). */
  url: string;
};

const TEXT_ENCODER = new TextEncoder();

const OkpJwkSchema = z.looseObject({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: Base64Url32Schema,
});

const EcP256JwkSchema = z.looseObject({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: Base64Url32Schema,
  y: Base64Url32Schema,
});

const EcP384JwkSchema = z.looseObject({
  kty: z.literal('EC'),
  crv: z.literal('P-384'),
  x: Base64Url48Schema,
  y: Base64Url48Schema,
});

export type DpopPublicJwk =
  | z.infer<typeof OkpJwkSchema>
  | z.infer<typeof EcP256JwkSchema>
  | z.infer<typeof EcP384JwkSchema>;

const DpopHeaderSchema = z
  .discriminatedUnion('alg', [
    z.looseObject({ typ: z.literal(DPOP_HEADER_TYPE), alg: z.literal('EdDSA'), jwk: OkpJwkSchema }),
    z.looseObject({
      typ: z.literal(DPOP_HEADER_TYPE),
      alg: z.literal('ES256'),
      jwk: EcP256JwkSchema,
    }),
    z.looseObject({
      typ: z.literal(DPOP_HEADER_TYPE),
      alg: z.literal('ES384'),
      jwk: EcP384JwkSchema,
    }),
  ])
  .refine(({ jwk }) => isPublicJwk(jwk), 'private key material is forbidden in DPoP header jwk');

const DpopClaimsSchema = z.looseObject({
  jti: z.string().regex(/^[\x21-\x7e]{16,128}$/),
  htm: z.string().min(1),
  htu: z.string().min(1),
  iat: z.number().int(),
  ath: DpopJktSchema.optional(),
  /** RFC 9449 §8 server nonce, sent by clients once the server has issued one. */
  nonce: z.string().optional(),
});

/** Constant-time equality over ASCII base64url strings of equal expected length. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** RFC 3986 §6.2.2.2 percent-encoding normalization for unreserved characters. */
function normalizePercentEncoding(path: string): string {
  return path.replace(/%([0-9A-Fa-f]{2})/g, (_triplet, hex: string) => {
    const char = String.fromCharCode(Number.parseInt(hex, 16));
    return /^[A-Za-z0-9\-._~]$/.test(char) ? char : `%${hex.toUpperCase()}`;
  });
}

function canonicalTargetUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return `${parsed.origin}${normalizePercentEncoding(parsed.pathname)}`;
}

/** RFC 9449 §4.3 item 9: `htu` must carry no query, fragment, or userinfo. */
function canonicalProofHtu(htu: string): string | null {
  if (htu.includes('?') || htu.includes('#')) return null;
  let parsed: URL;
  try {
    parsed = new URL(htu);
  } catch {
    return null;
  }
  if (parsed.search !== '' || parsed.hash !== '') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  return `${parsed.origin}${normalizePercentEncoding(parsed.pathname)}`;
}

/** RFC 7638 canonical SHA-256 JWK thumbprint (base64url without padding). */
export async function computeJwkThumbprint(jwk: DpopPublicJwk): Promise<string> {
  const canonical =
    jwk.kty === 'OKP'
      ? JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x })
      : JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  const digest = await crypto.subtle.digest('SHA-256', TEXT_ENCODER.encode(canonical));
  return base64url.encode(new Uint8Array(digest));
}

/** RFC 9449 §4.2 access token hash `ath`: base64url(SHA-256(ASCII(accessToken))). */
export async function computeDpopAth(accessToken: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', TEXT_ENCODER.encode(accessToken));
  return base64url.encode(new Uint8Array(digest));
}

async function decideDpopReplay(
  consumeJti: DpopReplayCheck,
  jti: string,
  iat: number,
  jkt: string
): Promise<DpopReplayDecision> {
  if (typeof consumeJti.decide === 'function') {
    const decision = await consumeJti.decide(jti, iat, jkt);
    if (decision === 'accepted' || decision === 'replayed' || decision === 'capacity') {
      return decision;
    }
    // Treat an unrecognized decision as a replay so a shared store's unexpected value is refused.
    return 'replayed';
  }
  return (await consumeJti(jti, iat, jkt)) ? 'accepted' : 'replayed';
}

async function verifyDpopSignature(
  header: z.infer<typeof DpopHeaderSchema>,
  signingInput: Uint8Array<ArrayBuffer>,
  signature: Uint8Array<ArrayBuffer>
): Promise<boolean> {
  try {
    if (header.alg === 'EdDSA') {
      if (signature.byteLength !== 64) return false;
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: 'OKP', crv: 'Ed25519', x: header.jwk.x, ext: true },
        'Ed25519',
        false,
        ['verify']
      );
      return await crypto.subtle.verify('Ed25519', key, signature, signingInput);
    }
    const isP256 = header.alg === 'ES256';
    const expectedBytes = isP256 ? 64 : 96;
    if (signature.byteLength !== expectedBytes) return false;
    const namedCurve = isP256 ? 'P-256' : 'P-384';
    const hash = isP256 ? 'SHA-256' : 'SHA-384';
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: namedCurve, x: header.jwk.x, y: header.jwk.y, ext: true },
      { name: 'ECDSA', namedCurve },
      false,
      ['verify']
    );
    return await crypto.subtle.verify({ name: 'ECDSA', hash }, key, signature, signingInput);
  } catch {
    return false;
  }
}

export type DpopProofVerifyResult =
  | { ok: true; jkt: string; jti: string; iat: number; ath?: string; nonce?: string }
  | { ok: false; reason: DpopFailureReason };

/**
 * Verifies an RFC 9449 §4.3 DPoP proof against `method` and `url` and returns the embedded key's
 * RFC 7638 SHA-256 thumbprint (`jkt`).
 */
export async function verifyDpopProof(input: {
  proof: string;
  method: string;
  url: string;
  nowSeconds?: number;
  consumeJti?: DpopReplayCheck;
}): Promise<DpopProofVerifyResult> {
  const { proof, method, url } = input;
  if (proof.length === 0 || proof.length > DPOP_MAX_PROOF_LENGTH || proof.includes(',')) {
    return { ok: false, reason: 'dpop_invalid' };
  }
  const jws = decodeJws(proof);
  if (jws === null || hasJwsExtension(jws.header)) {
    return { ok: false, reason: 'dpop_invalid' };
  }
  const header = DpopHeaderSchema.safeParse(jws.header);
  if (!header.success) return { ok: false, reason: 'dpop_invalid' };

  const claims = DpopClaimsSchema.safeParse(jws.payload);
  if (!claims.success) return { ok: false, reason: 'dpop_invalid' };

  // RFC 9110 section 9.1 / RFC 9449 section 4.3: HTTP method tokens are case-sensitive.
  if (claims.data.htm !== method) {
    return { ok: false, reason: 'dpop_htm_mismatch' };
  }
  const expectedHtu = canonicalTargetUrl(url);
  const actualHtu = canonicalProofHtu(claims.data.htu);
  if (expectedHtu === null || actualHtu === null || actualHtu !== expectedHtu) {
    return { ok: false, reason: 'dpop_htu_mismatch' };
  }
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - claims.data.iat) > TOKEN_CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: 'dpop_iat' };
  }
  if (!(await verifyDpopSignature(header.data, jws.signingInput, jws.signature))) {
    return { ok: false, reason: 'dpop_invalid' };
  }
  const jkt = await computeJwkThumbprint(header.data.jwk);
  if (input.consumeJti !== undefined) {
    const decision = await decideDpopReplay(
      input.consumeJti,
      claims.data.jti,
      claims.data.iat,
      jkt
    );
    if (decision === 'replayed') return { ok: false, reason: 'dpop_replayed' };
    if (decision === 'capacity') return { ok: false, reason: 'dpop_replay_capacity' };
  }
  return {
    ok: true,
    jkt,
    jti: claims.data.jti,
    iat: claims.data.iat,
    ...(claims.data.ath !== undefined ? { ath: claims.data.ath } : {}),
    ...(claims.data.nonce !== undefined ? { nonce: claims.data.nonce } : {}),
  };
}

/**
 * Verifies an RFC 9449 §7.1 resource-server DPoP proof bound to an access token carrying
 * `cnf.jkt`: checks `htm`, `htu`, `iat`, signature, `jkt === expectedJkt`, required
 * `ath === base64url(SHA-256(accessToken))`, and optional single-use `jti` replay protection.
 */
export async function verifyResourceDpopProof(input: {
  proof: string;
  method: string;
  url: string;
  accessToken: string;
  expectedJkt: string;
  nowSeconds?: number;
  consumeJti?: DpopReplayCheck;
}): Promise<
  { ok: true; jkt: string; jti: string; iat: number } | { ok: false; reason: DpopFailureReason }
> {
  // Check cryptographic proof + binding before recording `jti` so a forged binding cannot poison
  // replay state for another token.
  const checked = await verifyDpopProof({
    proof: input.proof,
    method: input.method,
    url: input.url,
    nowSeconds: input.nowSeconds,
  });
  if (!checked.ok) return checked;
  if (!constantTimeEqual(checked.jkt, input.expectedJkt)) {
    return { ok: false, reason: 'dpop_jkt_mismatch' };
  }
  if (checked.ath === undefined) {
    return { ok: false, reason: 'dpop_ath_mismatch' };
  }
  const expectedAth = await computeDpopAth(input.accessToken);
  if (!constantTimeEqual(checked.ath, expectedAth)) {
    return { ok: false, reason: 'dpop_ath_mismatch' };
  }
  if (input.consumeJti !== undefined) {
    const decision = await decideDpopReplay(
      input.consumeJti,
      checked.jti,
      checked.iat,
      checked.jkt
    );
    if (decision === 'replayed') return { ok: false, reason: 'dpop_replayed' };
    if (decision === 'capacity') return { ok: false, reason: 'dpop_replay_capacity' };
  }
  return { ok: true, jkt: checked.jkt, jti: checked.jti, iat: checked.iat };
}
