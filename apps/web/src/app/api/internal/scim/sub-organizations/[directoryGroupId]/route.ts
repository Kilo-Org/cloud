import {
  deleteDirectorySubOrganization,
  upsertDirectorySubOrganization,
} from '@/lib/scim/directory-sync';
import { createDirectorySyncHandler } from '@/lib/scim/directory-sync-response';
import { DirectorySubOrganizationUpsertSchema } from '@kilocode/scim-contracts';

/** Writes to the PostgreSQL primary, so it must run beside it. */
export const preferredRegion = 'fra1';

/**
 * Binds a WorkOS directory group to a sub-organization under the organization
 * that owns the directory. Idempotent, and applies renames on repeat.
 */
export const PUT = createDirectorySyncHandler({
  route: 'scim_sub_organizations',
  operation: 'upsert sub-organization',
  paramKey: 'directoryGroupId',
  schema: DirectorySubOrganizationUpsertSchema,
  run: (directoryGroupId, body) => upsertDirectorySubOrganization(directoryGroupId, body),
});

/** Soft-deletes the sub-organization bound to a directory group. Idempotent. */
export const DELETE = createDirectorySyncHandler({
  route: 'scim_sub_organizations',
  operation: 'delete sub-organization',
  paramKey: 'directoryGroupId',
  run: directoryGroupId => deleteDirectorySubOrganization(directoryGroupId),
});
