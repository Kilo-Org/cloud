import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  addAdminAuditMetadata,
  adminActionContextFromHeaders,
  auditedAdminRoute,
  recordAdminAction,
  recordAdminActions,
  redactEmailAddressesInAuditText,
  setAdminAuditActor,
  setAdminAuditOutcome,
  userActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { bulkBlockUsers, type BulkBlockResponse } from '@/lib/abuse/bulkBlock';
import { BULK_BLOCK_MAX_IDENTIFIERS } from '@/lib/abuse/bulk-block-limit';

export const maxDuration = 120;

const schema = z.object({
  kilo_user_emails_or_ids: z
    .array(z.string().min(1))
    .min(1)
    .max(BULK_BLOCK_MAX_IDENTIFIERS, `Submit at most ${BULK_BLOCK_MAX_IDENTIFIERS} IDs or emails`),
  block_reason: z.string().trim().min(1),
});

export const POST = auditedAdminRoute(
  { kind: 'handler', actions: ['user.bulk_block'] },
  async (request: NextRequest): Promise<NextResponse<BulkBlockResponse | { error: string }>> => {
    const { user, authFailedResponse } = await getUserFromAuth({ adminOnly: true });
    if (authFailedResponse) return authFailedResponse;
    setAdminAuditActor(user);

    const body: unknown = await request.json().catch(() => undefined);
    const parsed = schema.safeParse(body);
    if (!parsed.success)
      return NextResponse.json(
        {
          success: false,
          error: `Validation error: ${parsed.error.issues.map(i => i.message).join(', ')}`,
          foundIds: [],
        },
        { status: 400 }
      );
    const { kilo_user_emails_or_ids, block_reason } = parsed.data;
    const blockReason = redactEmailAddressesInAuditText(block_reason);
    const audit = adminActionContextFromHeaders(user, request.headers);
    // One row per user the update actually blocked.
    const result = await bulkBlockUsers(
      kilo_user_emails_or_ids,
      block_reason,
      user.id,
      async userIds => {
        await recordAdminActions(
          audit,
          userIds.map(userId => ({
            action: 'user.bulk_block',
            target: userActionTarget(userId),
            message: 'Blocked in a bulk block',
            metadata: { blockReason, batchSize: userIds.length },
          }))
        );
      }
    );
    if (result.success && result.updatedCount === 0) {
      await recordAdminAction(audit, {
        action: 'user.bulk_block',
        target: null,
        message: 'Bulk block made no changes',
        metadata: {
          blockReason,
          alreadyBlockedCount: result.alreadyBlockedCount,
          skippedCount: result.skippedCount,
        },
      });
    } else if (!result.success && result.batchFailure) {
      addAdminAuditMetadata({ blockReason, batchSize: result.batchFailure.batchSize });
      setAdminAuditOutcome({
        outcome: 'failure',
        errorCode: result.batchFailure.code,
        inputRejected: false,
      });
    } else if (!result.success && result.forbiddenSuperadmin) {
      setAdminAuditOutcome({
        outcome: 'failure',
        errorCode: '403',
        inputRejected: false,
      });
    }
    const status = result.success
      ? 200
      : result.batchFailure
        ? 500
        : result.forbiddenSuperadmin
          ? 403
          : 400;
    return NextResponse.json(result, { status });
  }
);
