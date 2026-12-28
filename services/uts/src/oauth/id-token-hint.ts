import { UTS_ID_TOKEN_JWT_TYPE, UtsSignerKidSchema } from '@kilocode/uts-contracts';
import { compactVerify, decodeProtectedHeader } from 'jose';
import { z } from 'zod';
import { type AccessTokenKeys, importKeyCached } from '../account/bearer';
import type { UtsConfig } from '../env';
import { isIdTokenSigningAlg } from '../keys/ed25519';

/**
 * The `id_token_hint` of an end-session request (OIDC RP-Initiated Logout 1.0 section 2) or of an
 * authorization request (OIDC Core 3.1.2.1): the OP must validate that it issued the ID Token. UTS
 * checks the token is a compact JWS with `typ: JWT` and a `uts-token-` (`ML-DSA-87` or `EdDSA`) or
 * `uts-oidc-` (`ES384`) kid of the signer key set, that its `alg` is that key's and the signature
 * verifies under it, and that `iss` is this environment's issuer. The specification asks the OP to
 * accept an ID Token whose `exp` has passed, which is often the only one the RP holds, so time is
 * not checked. The hint names the client (`aud`) and the user (`sub`); nothing else is read from
 * it.
 *
 * A well-formed token `kid` the key set no longer holds is `retired`, not `invalid`: an RP may
 * keep an ID Token past its signing key's 70-minute retirement window, and its user must still be
 * able to sign out. `/logout` then ignores the hint, which proves nothing; `/authorize` refuses it,
 * because it could not hold the ID Token it issues to the user the hint names.
 */

/** Accommodates both EdDSA and ML-DSA-87 (~6.7 KB) ID Tokens; longer values are refused early. */
const MAX_HINT_LENGTH = 16 * 1024;

const HintClaimsSchema = z.looseObject({
  iss: z.string(),
  aud: z.string().min(1),
  sub: z.string().min(1),
});

export type IdTokenHint =
  | { status: 'valid'; clientId: string; subject: string }
  | { status: 'invalid' }
  /** A token `kid` the signer key set no longer publishes; the hint cannot be checked. */
  | { status: 'retired' }
  /** The signer key set could not be read; a retry can succeed. */
  | { status: 'unavailable' };

export async function verifyIdTokenHint(
  hint: string,
  config: UtsConfig,
  keys: AccessTokenKeys
): Promise<IdTokenHint> {
  if (hint.length > MAX_HINT_LENGTH) return { status: 'invalid' };
  let header;
  try {
    header = decodeProtectedHeader(hint);
  } catch {
    return { status: 'invalid' };
  }
  const kid = UtsSignerKidSchema.safeParse(header.kid);
  if (!isIdTokenSigningAlg(header.alg) || header.typ !== UTS_ID_TOKEN_JWT_TYPE || !kid.success) {
    return { status: 'invalid' };
  }
  const found = await keys(kid.data);
  if (found.status === 'unavailable') return { status: 'unavailable' };
  if (found.status === 'unknown') return { status: 'retired' };
  if (header.alg !== found.key.alg) return { status: 'invalid' };
  let payload: unknown;
  try {
    const verified = await compactVerify(hint, await importKeyCached(kid.data, found.key), {
      algorithms: [found.key.alg],
    });
    payload = JSON.parse(new TextDecoder().decode(verified.payload));
  } catch (err) {
    if (err instanceof Error && err.name === 'NotSupportedError') {
      return { status: 'unavailable' };
    }
    return { status: 'invalid' };
  }
  const claims = HintClaimsSchema.safeParse(payload);
  if (!claims.success || claims.data.iss !== config.endpoints.issuer) {
    return { status: 'invalid' };
  }
  return { status: 'valid', clientId: claims.data.aud, subject: claims.data.sub };
}
