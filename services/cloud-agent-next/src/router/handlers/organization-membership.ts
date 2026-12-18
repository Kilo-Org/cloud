import { TRPCError } from '@trpc/server';
import type { WorkerDb } from '@kilocode/db/client';
import { hasOrganizationAccess } from '@kilocode/worker-utils';

export async function assertOrganizationMembership(
  db: WorkerDb,
  userId: string,
  organizationId: string
): Promise<void> {
  const allowed = await hasOrganizationAccess(db, {
    kiloUserId: userId,
    organizationId,
  });

  if (!allowed) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You do not have access to this organization',
    });
  }
}
