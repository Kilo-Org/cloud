import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';

/**
 * The header that carries the signed target binding of one export dispatch. The dispatch call
 * signs the exact export id and generation next to the caller's own proof, so a proof minted for
 * one dispatch cannot authorize another: the receiver rejects a body that disagrees before it
 * reads the export row.
 */
export const EXPORT_DISPATCH_TARGET_HEADER = 'x-kilo-export-target';

/** The binding's own audience, so a target token never verifies as a user assertion. */
export const EXPORT_DISPATCH_TARGET_AUDIENCE = 'user-data-export:dispatch-target';

/** The longest lifetime of a target binding: the assertion it accompanies lives five minutes. */
export const EXPORT_DISPATCH_TARGET_TTL_SECONDS = 300;

/**
 * The claims of one target binding, exactly. `kiloUserId` is the account the sending server
 * signed for; the receiver requires it to equal the subject of the caller's own proof, which is
 * what stops a binding from one account travelling with another account's token.
 */
export const ExportDispatchTargetClaimsSchema = z.strictObject({
  aud: z.literal(EXPORT_DISPATCH_TARGET_AUDIENCE),
  kiloUserId: z.string().min(1),
  exportId: z.uuid(),
  generation: z.number().int().nonnegative(),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().nonnegative(),
});

export type ExportDispatchTargetClaims = z.infer<typeof ExportDispatchTargetClaimsSchema>;

/** The legacy assertion's clock limit: `iat` at most 30 s ahead. */
const MAX_FUTURE_IAT_SECONDS = 30;

type DispatchTarget = Pick<ExportDispatchTargetClaims, 'kiloUserId' | 'exportId' | 'generation'>;

export function mintExportDispatchTarget({
  kiloUserId,
  exportId,
  generation,
  secret,
  nowSeconds = Math.floor(Date.now() / 1000),
}: DispatchTarget & { secret: string; nowSeconds?: number }): Promise<string> {
  return new SignJWT({ kiloUserId, exportId, generation })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setAudience(EXPORT_DISPATCH_TARGET_AUDIENCE)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + EXPORT_DISPATCH_TARGET_TTL_SECONDS)
    .sign(new TextEncoder().encode(secret));
}

/**
 * Whether the signed target binding authorizes this caller for this exact export generation.
 *
 * A caller's own proof names only the account it was minted for, so on its own it authorizes
 * every export that account owns. The binding is what narrows it to one export and one
 * generation: the sending server signs the target next to the proof, and a request whose body
 * names another export or generation is refused before any export state is read.
 */
export async function verifyExportDispatchTarget(
  input: DispatchTarget & { token: string | null; secret: string; nowSeconds?: number }
): Promise<boolean> {
  if (input.token === null) return false;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  try {
    const { payload } = await jwtVerify(input.token, new TextEncoder().encode(input.secret), {
      audience: EXPORT_DISPATCH_TARGET_AUDIENCE,
      algorithms: ['HS256'],
      currentDate: new Date(now * 1000),
    });
    const claims = ExportDispatchTargetClaimsSchema.safeParse(payload).data;
    if (claims === undefined) return false;
    if (
      claims.iat > now + MAX_FUTURE_IAT_SECONDS ||
      claims.exp <= now ||
      claims.exp - claims.iat > EXPORT_DISPATCH_TARGET_TTL_SECONDS
    ) {
      return false;
    }
    return (
      claims.kiloUserId === input.kiloUserId &&
      claims.exportId === input.exportId &&
      claims.generation === input.generation
    );
  } catch {
    return false;
  }
}
