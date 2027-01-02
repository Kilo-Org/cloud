import { upsertDirectoryUser } from '@/lib/scim/directory-sync';
import { createDirectorySyncHandler } from '@/lib/scim/directory-sync-response';
import { DirectoryUserUpsertSchema } from '@kilocode/scim-contracts';

/** Creates a Stripe customer and writes to the primary, so it runs beside it. */
export const preferredRegion = 'fra1';

/**
 * Binds a WorkOS directory user to a Kilo user, creating one if no existing
 * account matches. Idempotent.
 *
 * There is no DELETE here. A directory user leaving a directory is not an
 * account deletion: `softDeleteUser` anonymizes the account, rotates
 * credentials, and refuses outright when a live subscription or KiloClaw
 * instance exists. A `dsync.user.deleted`, and an update reporting the user
 * `inactive`, revoke the user's directory memberships instead, through
 * `users/[externalId]/memberships`.
 */
export const PUT = createDirectorySyncHandler({
  route: 'scim_user',
  operation: 'upsert user',
  paramKey: 'externalId',
  schema: DirectoryUserUpsertSchema,
  run: (externalId, body) => upsertDirectoryUser(externalId, body),
});
