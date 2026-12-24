import { createHash } from 'node:crypto';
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
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { BULK_BLOCK_MAX_IDENTIFIERS } from '@/lib/abuse/bulk-block-limit';

export const maxDuration = 120;

const MAX_BULK_BLOCK_BODY_BYTES = 1024 * 1024;

const schema = z.object({
  kilo_user_emails_or_ids: z
    .array(z.string().min(1))
    .min(1)
    .max(BULK_BLOCK_MAX_IDENTIFIERS, `Submit at most ${BULK_BLOCK_MAX_IDENTIFIERS} IDs or emails`),
  block_reason: z.string().trim().min(1),
});

type BulkBlockBody = z.infer<typeof schema>;
type BulkBlockBodyRead = z.ZodSafeParseResult<BulkBlockBody> | 'too_large';

/**
 * The step-up target of one bulk block: a digest of the exact accounts and reason. A passkey
 * confirmation for one list or reason never covers another, and the target names no email.
 */
function bulkBlockTargetId(body: BulkBlockBody): string {
  const identifiers = [...new Set(body.kilo_user_emails_or_ids)].sort();
  const digest = createHash('sha256')
    .update(JSON.stringify({ identifiers, blockReason: body.block_reason }))
    .digest('hex');
  return `bulk-block/${digest}`;
}

async function readBulkBlockBody(request: NextRequest): Promise<BulkBlockBodyRead> {
  try {
    return schema.safeParse(await readBoundedJson(request, MAX_BULK_BLOCK_BODY_BYTES));
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return 'too_large';
  }
}

export const POST = auditedAdminRoute(
  { kind: 'handler', actions: ['user.bulk_block'] },
  async (request: NextRequest): Promise<NextResponse<BulkBlockResponse | { error: string }>> => {
    // One body read per request, shared by the proof binding and the handler, so the proof names
    // exactly the accounts and reason this request blocks with.
    let bodyRead: Promise<BulkBlockBodyRead> | null = null;
    const readBody = () => (bodyRead ??= readBulkBlockBody(request));
    const { user, authFailedResponse } = await getUserFromAuth({
      adminOnly: true,
      requestTarget: async () => {
        const body = await readBody();
        return {
          kind: 'user',
          id: body !== 'too_large' && body.success ? bulkBlockTargetId(body.data) : null,
        };
      },
    });
    if (authFailedResponse) return authFailedResponse;
    setAdminAuditActor(user);

    const parsed = await readBody();
    if (parsed === 'too_large') {
      return NextResponse.json(
        { success: false, error: 'Request body too large', foundIds: [] },
        { status: 413 }
      );
    }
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
