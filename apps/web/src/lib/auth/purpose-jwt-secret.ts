import { hkdfSync } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';

/**
 * HS256 tokens Web mints for one purpose each, under a key derived from NEXTAUTH_SECRET with
 * HKDF-SHA-256 and a per-purpose label. A token minted for one purpose never verifies as another,
 * and none verifies as a NextAuth session or any other token signed with the raw secret.
 *
 * A token minted under the derived key names it in the `kid` header. A token without a `kid` was
 * minted with the raw secret before this key separation shipped: it verifies only with that
 * secret, and only when it was issued (`iat`) at or before `LEGACY_RAW_SECRET_MAX_IAT`
 * (2026-12-25T00:00:00Z, a 7-day rollout grace window), so a cookie in flight across the rollout
 * keeps working until it expires on its own while a raw-secret token minted later is refused.
 * Every other `kid` is refused.
 */
const PURPOSE_INFO = {
  'turnstile-jwt': 'kilo:turnstile-jwt:v1',
  'account-linking-session': 'kilo:account-linking-session:v1',
} as const;

type JwtPurpose = keyof typeof PURPOSE_INFO;
const KEY_ID = 'hkdf-v1';
const ALGORITHM = 'HS256';
/** The latest `iat` a `kid`-less token signed with the raw secret may carry. */
export const LEGACY_RAW_SECRET_MAX_IAT = Math.floor(Date.UTC(2026, 11, 25, 0, 0, 0) / 1000);

let derived: { source: string; keys: Map<JwtPurpose, Buffer> } | undefined;

/** The purpose key under the current secret, re-derived when the read secret changes. */
function purposeKey(secret: string, purpose: JwtPurpose): Buffer {
  if (derived?.source !== secret) derived = { source: secret, keys: new Map() };
  let key = derived.keys.get(purpose);
  if (key === undefined) {
    key = Buffer.from(hkdfSync('sha256', secret, '', PURPOSE_INFO[purpose], 32));
    derived.keys.set(purpose, key);
  }
  return key;
}

/** Signs `payload` with its purpose key and names that key in the `kid` header. */
export async function signPurposeJwt(
  purpose: JwtPurpose,
  payload: object,
  expiresIn?: number
): Promise<string> {
  const key = purposeKey(await readNextAuthSecret(), purpose);
  return jwt.sign(payload, key, {
    ...(expiresIn === undefined ? {} : { expiresIn }),
    algorithm: ALGORITHM,
    keyid: KEY_ID,
  });
}

/**
 * Verifies a token minted by `signPurposeJwt` for `purpose`, or a pre-rollout token without a
 * `kid` under the raw secret. Throws like `jwt.verify` on every refusal.
 */
export async function verifyPurposeJwt(
  purpose: JwtPurpose,
  token: string
): Promise<string | jwt.JwtPayload> {
  const decoded = jwt.decode(token, { complete: true });
  if (decoded === null) throw new jwt.JsonWebTokenError('jwt malformed');
  const { kid } = decoded.header;
  if (kid !== undefined && kid !== KEY_ID) throw new jwt.JsonWebTokenError('jwt key id unknown');
  if (kid === undefined) {
    const payload = decoded.payload;
    const iat =
      payload !== null && typeof payload === 'object'
        ? (payload as Record<string, unknown>).iat
        : undefined;
    if (
      typeof iat !== 'number' ||
      !Number.isFinite(iat) ||
      iat < 0 ||
      iat > LEGACY_RAW_SECRET_MAX_IAT
    ) {
      throw new jwt.JsonWebTokenError('jwt key id required');
    }
  }

  const secret = await readNextAuthSecret();
  const key = kid === KEY_ID ? purposeKey(secret, purpose) : secret;
  return jwt.verify(token, key, { algorithms: [ALGORITHM] });
}
