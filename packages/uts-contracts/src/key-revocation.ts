import { z } from 'zod';
import { UtsSignerIndexSchema, UtsTokenKidSchema } from './jwks';

/**
 * The emergency removal of one signing key (design 5.7).
 *
 * `POST /internal/keys/revoke-kid` on the mint Worker takes the `kid` of a key one signer object
 * publishes, removes it from that object at once (`UtsSignerDO.removeKid`) and writes the entry
 * the revocation feed carries, so every verifier rejects the tokens it signed within the feed's
 * head age. The route is a staff action: the scope is behind a passkey step-up, held only through
 * a per-browser-session mint, and admitted only for the `web` workload that runs the admin
 * console. A `kid` is public; nothing here accepts or returns key material.
 */
export const UTS_KEYS_REVOKE_KID_PATH = '/internal/keys/revoke-kid';

/** The one STS scope of the route; its audience is `uts` (`UTS_INTERNAL_AUDIENCE`). */
export const UTS_KEYS_REVOKE_KID_SCOPE = 'uts:keys.revoke-kid';

/**
 * The header carrying the approving operator's own UTS access token for the route's scope, minted
 * from their live browser session after the passkey step-up. The route admits the `web` STS
 * workload and the staff session together: the workload only proves the admin console asked.
 */
export const UTS_KEYS_STAFF_TOKEN_HEADER = 'X-Uts-Staff-Authorization';

/**
 * The staff list the scope's subjects name (design 4.3). STS decides who may mint the scope; the
 * name here records that no durable grant, PAT or third-party client can hold it.
 */
export const UTS_KEYS_STAFF_LIST = 'kilo-platform-admins';

/** The removal request: the `kid` to remove. The signer index comes from the `kid`. */
export const RevokeKidRequestSchema = z.strictObject({
  kid: UtsTokenKidSchema,
});
export type RevokeKidRequest = z.infer<typeof RevokeKidRequestSchema>;

/**
 * What the route answers: the `kid`, its signer, and until when verifiers must keep rejecting it
 * (`revokeUntil`, epoch milliseconds; the last token the key can have signed is expired then).
 */
export const RevokeKidAnswerSchema = z.strictObject({
  kid: UtsTokenKidSchema,
  signer: UtsSignerIndexSchema,
  revokeUntil: z.number().int().positive(),
});
export type RevokeKidAnswer = z.infer<typeof RevokeKidAnswerSchema>;
