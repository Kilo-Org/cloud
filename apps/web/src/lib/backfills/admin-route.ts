import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  addAdminAuditMetadata,
  adminActionContextFromHeaders,
  auditedAdminRoute,
  recordAdminActions,
  setAdminAuditActor,
  userActionTarget,
  type AdminActionEntry,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { BACKFILL_MANIFEST, type BackfillJobId } from '@/lib/backfills/manifest';

type BackfillErrorResponse = { error: string };

export type BackfillPostContext = {
  user: Parameters<typeof setAdminAuditActor>[0];
  recordUserActions: (
    userIds: readonly string[],
    action: AdminActionEntry['action'],
    message: string
  ) => Promise<void>;
  addAuditMetadata: (metadata: Record<string, unknown>) => void;
};

export function createBackfillCountRoute<TCounts>(loadCounts: () => Promise<TCounts>) {
  return async function GET(): Promise<NextResponse<TCounts | BackfillErrorResponse>> {
    const { authFailedResponse } = await getUserFromAuth({ adminOnly: true });
    if (authFailedResponse) return authFailedResponse;

    return NextResponse.json(await loadCounts());
  };
}

export function createBackfillPostRoute<TResult extends Record<string, unknown>>(options: {
  job: BackfillJobId;
  run: (context: BackfillPostContext) => Promise<TResult>;
}) {
  return auditedAdminRoute(
    { kind: 'declarative', action: BACKFILL_MANIFEST[options.job].auditAction },
    async (request: Request): Promise<NextResponse<TResult | BackfillErrorResponse>> => {
      const { user, authFailedResponse } = await getUserFromAuth({ adminOnly: true });
      if (authFailedResponse) return authFailedResponse;
      setAdminAuditActor(user);

      const auditContext = adminActionContextFromHeaders(user, request.headers);
      let extraMetadata: Record<string, unknown> = {};
      const result = await options.run({
        user,
        recordUserActions: async (userIds, action, message) => {
          await recordAdminActions(
            auditContext,
            userIds.map(userId => ({
              action,
              target: userActionTarget(userId),
              message,
            }))
          );
        },
        addAuditMetadata: metadata => {
          extraMetadata = { ...extraMetadata, ...metadata };
        },
      });
      addAdminAuditMetadata({ ...result, ...extraMetadata });
      return NextResponse.json(result);
    }
  );
}
