import {
  deleteDirectoryOrganization,
  upsertDirectoryOrganization,
} from '@/lib/scim/directory-sync';
import { createDirectorySyncHandler } from '@/lib/scim/directory-sync-response';
import { DirectoryOrganizationUpsertSchema } from '@kilocode/scim-contracts';

/** Writes to the PostgreSQL primary, so it must run beside it. */
export const preferredRegion = 'fra1';

/** Binds a WorkOS directory to a parent organization. Idempotent. */
export const PUT = createDirectorySyncHandler({
  route: 'scim_organizations',
  operation: 'upsert organization',
  paramKey: 'directoryId',
  schema: DirectoryOrganizationUpsertSchema,
  run: (directoryId, body) => upsertDirectoryOrganization(directoryId, body),
});

/** Soft-deletes the organization bound to a directory. Idempotent. */
export const DELETE = createDirectorySyncHandler({
  route: 'scim_organizations',
  operation: 'delete organization',
  paramKey: 'directoryId',
  run: directoryId => deleteDirectoryOrganization(directoryId),
});
