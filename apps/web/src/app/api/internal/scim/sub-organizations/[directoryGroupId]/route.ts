import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { authorizeInternalRouteRequest } from '@/lib/internal-api-auth';
import {
  deleteDirectorySubOrganization,
  upsertDirectorySubOrganization,
} from '@/lib/scim/directory-sync';
import { DirectorySubOrganizationUpsertSchema, WorkOSIdSchema } from '@kilocode/scim-contracts';
import { directorySyncErrorResponse } from '@/lib/scim/directory-sync-response';

/** Writes to the PostgreSQL primary, so it must run beside it. */
export const preferredRegion = 'fra1';

type RouteParams = { params: Promise<{ directoryGroupId: string }> };

/**
 * Binds a WorkOS directory group to a sub-organization under the organization
 * that owns the directory. Idempotent, and applies renames on repeat.
 */
export async function PUT(request: NextRequest, { params }: RouteParams): Promise<NextResponse> {
  const auth = await authorizeInternalRouteRequest(request, 'scim_sync', 'scim_sub_organizations');
  if (auth instanceof Response) return auth;

  const { directoryGroupId } = await params;
  const parsed = DirectorySubOrganizationUpsertSchema.safeParse(
    await request.json().catch(() => null)
  );
  const pathId = WorkOSIdSchema.safeParse(directoryGroupId);
  if (!parsed.success || !pathId.success) {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }

  try {
    return NextResponse.json(await upsertDirectorySubOrganization(pathId.data, parsed.data));
  } catch (error) {
    return directorySyncErrorResponse('upsert sub-organization', pathId.data, error);
  }
}

/** Soft-deletes the sub-organization bound to a directory group. Idempotent. */
export async function DELETE(request: NextRequest, { params }: RouteParams): Promise<NextResponse> {
  const auth = await authorizeInternalRouteRequest(request, 'scim_sync', 'scim_sub_organizations');
  if (auth instanceof Response) return auth;

  const { directoryGroupId } = await params;
  const pathId = WorkOSIdSchema.safeParse(directoryGroupId);
  if (!pathId.success) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }

  try {
    return NextResponse.json(await deleteDirectorySubOrganization(pathId.data));
  } catch (error) {
    return directorySyncErrorResponse('delete sub-organization', pathId.data, error);
  }
}
