import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { authorizeInternalRouteRequest } from '@/lib/internal-api-auth';
import { upsertDirectoryUser } from '@/lib/scim/directory-sync';
import { DirectoryUserUpsertSchema } from '@kilocode/scim-contracts';
import { directorySyncErrorResponse } from '@/lib/scim/directory-sync-response';

/** Creates a Stripe customer and writes to the primary, so it runs beside it. */
export const preferredRegion = 'fra1';

type RouteParams = { params: Promise<{ externalId: string }> };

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
export async function PUT(request: NextRequest, { params }: RouteParams): Promise<NextResponse> {
  const auth = await authorizeInternalRouteRequest(request, 'scim_sync', 'scim_user');
  if (auth instanceof Response) return auth;

  const { externalId } = await params;
  const parsed = DirectoryUserUpsertSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || externalId === '') {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }

  try {
    const result = await upsertDirectoryUser(externalId, parsed.data);
    console.info('[scim] directory user upsert', {
      externalId,
      directoryId: parsed.data.directoryId,
      kiloUserId: result.id,
      created: result.created,
    });
    return NextResponse.json(result);
  } catch (error) {
    return directorySyncErrorResponse('upsert user', externalId, error);
  }
}
