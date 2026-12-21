import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import {
  USER_DATA_EXPORT_ASSERTION_MAX_FUTURE_IAT_SECONDS,
  USER_DATA_EXPORT_ASSERTION_TTL_SECONDS,
} from './internal-service-token-audiences';

/**
 * The header carries a signed binding of the exact export and generation to the UTS bearer
 * minted for that dispatch. The receiver checks the target and the verified bearer's jti before
 * it reads any export state.
 */
export const EXPORT_DISPATCH_TARGET_HEADER = 'x-kilo-export-target';

/** The binding's own audience, so a target token never verifies as a user assertion. */
export const EXPORT_DISPATCH_TARGET_AUDIENCE = 'user-data-export:dispatch-target';

/** The longest lifetime of a target binding: the assertion it accompanies lives five minutes. */
export const EXPORT_DISPATCH_TARGET_TTL_SECONDS = USER_DATA_EXPORT_ASSERTION_TTL_SECONDS;

export const ExportDispatchTargetClaimsSchema = z.strictObject({
  aud: z.literal(EXPORT_DISPATCH_TARGET_AUDIENCE),
  kiloUserId: z.string().min(1),
  utsJti: z.string().min(1),
  exportId: z.uuid(),
  generation: z.number().int().nonnegative(),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().nonnegative(),
});

export type ExportDispatchTargetClaims = z.infer<typeof ExportDispatchTargetClaimsSchema>;

type DispatchTarget = Pick<
  ExportDispatchTargetClaims,
  'kiloUserId' | 'utsJti' | 'exportId' | 'generation'
>;

export function mintExportDispatchTarget({
  kiloUserId,
  utsJti,
  exportId,
  generation,
  secret,
  nowSeconds = Math.floor(Date.now() / 1000),
}: DispatchTarget & { secret: string; nowSeconds?: number }): Promise<string> {
  return new SignJWT({ kiloUserId, utsJti, exportId, generation })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setAudience(EXPORT_DISPATCH_TARGET_AUDIENCE)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + EXPORT_DISPATCH_TARGET_TTL_SECONDS)
    .sign(new TextEncoder().encode(secret));
}

/**
 * Whether this binding names the verified bearer and the exact requested export generation.
 * `fallbackSecret`, when set and different, is tried after `secret` so tokens signed before a
 * dedicated-secret cutover keep verifying until they expire.
 */
export async function verifyExportDispatchTarget(
  input: DispatchTarget & {
    token: string | null;
    secret: string;
    fallbackSecret?: string;
    nowSeconds?: number;
  }
): Promise<boolean> {
  if (input.token === null) return false;
  const token = input.token;
  // Sampled once so the primary and fallback attempts judge expiry against the same instant.
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (await verifyWithSecret(input, token, input.secret, now)) return true;
  return (
    input.fallbackSecret !== undefined &&
    input.fallbackSecret.length > 0 &&
    input.fallbackSecret !== input.secret &&
    (await verifyWithSecret(input, token, input.fallbackSecret, now))
  );
}

async function verifyWithSecret(
  input: DispatchTarget,
  token: string,
  secret: string,
  now: number
): Promise<boolean> {
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
      audience: EXPORT_DISPATCH_TARGET_AUDIENCE,
      algorithms: ['HS256'],
      currentDate: new Date(now * 1000),
    });
    const claims = ExportDispatchTargetClaimsSchema.safeParse(payload).data;
    if (claims === undefined) return false;
    if (
      claims.iat > now + USER_DATA_EXPORT_ASSERTION_MAX_FUTURE_IAT_SECONDS ||
      claims.exp <= now ||
      claims.exp - claims.iat > EXPORT_DISPATCH_TARGET_TTL_SECONDS
    ) {
      return false;
    }
    return (
      claims.kiloUserId === input.kiloUserId &&
      claims.utsJti === input.utsJti &&
      claims.exportId === input.exportId &&
      claims.generation === input.generation
    );
  } catch {
    return false;
  }
}
