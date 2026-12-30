import { addDirectoryMembership, removeDirectoryMembership } from '@/lib/scim/directory-sync';
import { createDirectorySyncHandler } from '@/lib/scim/directory-sync-response';
import { DirectoryMembershipSchema } from '@kilocode/scim-contracts';

/** Writes to the PostgreSQL primary, so it must run beside it. */
export const preferredRegion = 'fra1';

/**
 * Adds a directory user to the sub-organization its group maps to, and to that
 * sub-organization's parent. Idempotent.
 *
 * Clears a removal tombstone if one exists: for a directory-managed
 * organization the identity provider is authoritative, so a Kilo-side removal
 * does not outlive the directory's view. The response reports when that
 * happened.
 */
export const PUT = createDirectorySyncHandler({
  route: 'scim_memberships',
  operation: 'add membership',
  schema: DirectoryMembershipSchema,
  identifier: body => body.directoryGroupId,
  run: (_identifier, body) => addDirectoryMembership(body),
});

/**
 * Removes a directory user from the sub-organization its group maps to, writing
 * the removal tombstone. Idempotent.
 *
 * Only the sub-organization: a user may belong to sibling groups under the same
 * parent, so leaving one group must not revoke access to the directory's
 * organization.
 *
 * Converges instead of conflicting: a group or user Kilo never provisioned has
 * no membership to revoke, so this answers 200 with `removed: false` rather
 * than 409. Provisioning them first would create an account for a user who is
 * leaving the directory, and a 409 would hold the caller's cursor waiting for
 * an add that may never arrive. So `dsync.group.user_removed` needs no
 * prerequisite calls, unlike `dsync.group.user_added`.
 *
 * The body is read rather than taken from the path because a membership is
 * identified by a pair. `DELETE` with a body is unusual, but the alternative is
 * encoding two WorkOS identifiers into a path segment.
 */
export const DELETE = createDirectorySyncHandler({
  route: 'scim_memberships',
  operation: 'remove membership',
  schema: DirectoryMembershipSchema,
  identifier: body => body.directoryGroupId,
  run: (_identifier, body) => removeDirectoryMembership(body),
});
