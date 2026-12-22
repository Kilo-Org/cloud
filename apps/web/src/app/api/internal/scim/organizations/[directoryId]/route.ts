import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { authorizeInternalRouteRequest } from '@/lib/internal-api-auth';
import {
  deleteDirectoryOrganization,
  upsertDirectoryOrganization,
} from '@/lib/scim/directory-sync';
import { DirectoryOrganizationUpsertSchema, WorkOSIdSchema } from '@kilocode/scim-contracts';
import { directorySyncErrorResponse } from '@/lib/scim/directory-sync-response';

/** Writes to the PostgreSQL primary, so it must run beside it. */
export const preferredRegion = 'fra1';

type RouteParams = { params: Promise<{ directoryId: string }> };

/** Binds a WorkOS directory to a parent organization. Idempotent. */
export async function PUT(request: NextRequest, { params }: RouteParams): Promise<NextResponse> {
  const auth = await authorizeInternalRouteRequest(request, 'scim_sync', 'scim_organizations');
  if (auth instanceof Response) return auth;

  const { directoryId } = await params;
  const parsed = DirectoryOrganizationUpsertSchema.safeParse(
    await request.json().catch(() => null)
  );
  const pathId = WorkOSIdSchema.safeParse(directoryId);
  if (!parsed.success || !pathId.success) {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }

  try {
    return NextResponse.json(await upsertDirectoryOrganization(pathId.data, parsed.data));
  } catch (error) {
    return directorySyncErrorResponse('upsert organization', pathId.data, error);
  }
}

/** Soft-deletes the organization bound to a directory. Idempotent. */
export async function DELETE(request: NextRequest, { params }: RouteParams): Promise<NextResponse> {
  const auth = await authorizeInternalRouteRequest(request, 'scim_sync', 'scim_organizations');
  if (auth instanceof Response) return auth;

  const { directoryId } = await params;
  const pathId = WorkOSIdSchema.safeParse(directoryId);
  if (!pathId.success) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }

  try {
    return NextResponse.json(await deleteDirectoryOrganization(pathId.data));
  } catch (error) {
    return directorySyncErrorResponse('delete organization', pathId.data, error);
  }
}
