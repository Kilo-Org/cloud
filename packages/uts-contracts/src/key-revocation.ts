import { STS_UTS_KEYS_REVOKE_KID } from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { UtsSignerIndexSchema, UtsSignerKidSchema } from './jwks';

/**
 * The emergency removal of one signing key (design 5.7).
 *
 * `POST /internal/keys/revoke-kid` on the mint Worker takes the `kid` of a key one signer object
 * publishes, removes it from that object at once (`UtsSignerDO.removeKid`) and writes the entry
 * the revocation feed carries, so every verifier rejects the tokens it signed within the feed's
 * head age. The route is a staff action: the scope is behind a passkey step-up, held only through
 * a per-browser-session mint, and admitted only for the `web` workload that runs the admin
 * console. A `kid` is public; nothing here accepts or returns key material. The key is a token key
 * or an `ES384` OIDC key; a relying party reads no revocation feed, so for an OIDC key the removal
 * reaches it when it next reads the key set.
 */
export const UTS_KEYS_REVOKE_KID_PATH = '/internal/keys/revoke-kid';

/** The one STS scope of the route; its audience is `uts` (`UTS_INTERNAL_AUDIENCE`). */
export const UTS_KEYS_REVOKE_KID_SCOPE = STS_UTS_KEYS_REVOKE_KID.scope;

/**
 * The staff list the scope's subjects name (design 4.3). UTS decides who may mint the scope: the
 * browser-session mint rejects accounts not on the configured staff list, and the staff routes
 * re-check membership. STS only issues the separate `web` workload credential. The name here
 * records that no durable grant, PAT or third-party client can hold the scope.
 */
export const UTS_KEYS_STAFF_LIST = 'kilo-platform-admins';

/** The removal request: the `kid` to remove. The signer index comes from the `kid`. */
export const RevokeKidRequestSchema = z.strictObject({
  kid: UtsSignerKidSchema,
});
/**
 * What the route answers: the `kid`, its signer, and until when verifiers must keep rejecting it
 * (`revokeUntil`, epoch milliseconds; the last token the key can have signed is expired then).
 */
export const RevokeKidAnswerSchema = z.strictObject({
  kid: UtsSignerKidSchema,
  signer: UtsSignerIndexSchema,
  revokeUntil: z.number().int().positive(),
});
export type RevokeKidAnswer = z.infer<typeof RevokeKidAnswerSchema>;
