import { TRPCError } from '@trpc/server';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { UTS_RECOVERY_CLEAR_SCOPE } from '@kilocode/uts-contracts';
import {
  kilocode_users,
  uts_account_import_outbox,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { assertPrivilegedPermission } from '@/lib/admin/require-privileged-actor';
import { mintOperatorBrowserToken, utsRefusalCode } from '@/lib/admin/operator-browser-token';
import { UTS_RECOVERY_OPERATION_CONFLICT_MESSAGE } from '@/lib/admin/uts-recovery-messages';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
  redactEmailAddressesInAuditText,
  setAdminAuditTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  hasPendingDeletionRequest,
  isBlockedAccount,
} from '@kilocode/web-shared/lib/user/account-status';
import { clearUtsAccountRecoveryInWeb } from '@kilocode/web-shared/lib/uts-bff/credential-recovery-clear';
import { utsCredentialRecoveryOperator } from '@kilocode/web-shared/lib/uts-bff/credential-recovery-operator';
import { webAuthorityEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

function recoveryUnavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'UTS did not confirm the credential-recovery clear. Retrying is safe.',
  });
}

/** A named UTS refusal, answered with the code the operator can act on. */
function refusalError(error: string, httpStatus: number): TRPCError {
  switch (error) {
    case 'unknown_subject':
      return new TRPCError({ code: 'NOT_FOUND', message: 'UTS holds no account with that ID.' });
    case 'not_quarantined':
      return new TRPCError({
        code: 'CONFLICT',
        message: 'The account needs no credential-recovery clear.',
      });
    case 'hold_active':
      return new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'An authority hold is in progress for this account. Retry after it settles.',
      });
    case 'mailbox_pending':
      return new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'A mailbox move is unresolved for this account. Settle it before clearing.',
      });
    case 'operation_conflict':
      return new TRPCError({ code: 'CONFLICT', message: UTS_RECOVERY_OPERATION_CONFLICT_MESSAGE });
    case 'stale_version':
      return new TRPCError({
        code: 'CONFLICT',
        message:
          "The account's authority version moved past this clear, so a newer block stands. Re-read the account and retry.",
      });
    default:
      return new TRPCError({
        code: utsRefusalCode(httpStatus),
        message: `UTS refused the credential-recovery clear: ${error}.`,
      });
  }
}

/**
 * The Web-side preconditions of one clear and the authority version they authorize, read in one
 * repeatable-read snapshot: an account the Web blocks or is deleting, a mirror that is deleted or
 * holding an unconfirmed mailbox move, and an in-flight credential removal each make the clear
 * wrong — the removal, and an in-flight `email` write, would recreate
 * `credential_recovery_required` right after the cleanup. A hold-enrolled mirror is allowed only
 * while its committed recovery-required intent is what the clear repairs. Reading the version in
 * the same snapshot guarantees `p_source_version` names the exact state that passed the checks.
 */
async function readRecoveryPreconditions(tx: DrizzleTransaction, userId: string): Promise<number> {
  const [user] = await tx
    .select({
      id: kilocode_users.id,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      account_deletion_requested_at: kilocode_users.account_deletion_requested_at,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId));
  if (user === undefined) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'No such account.' });
  }
  if (isBlockedAccount(user) || hasPendingDeletionRequest(user)) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'The account is blocked or awaiting deletion. Clear that independent block before lifting the credential-recovery quarantine.',
    });
  }
  const [authority] = await tx
    .select({
      holdRequired: uts_web_authority_versions.hold_required,
      deleted: uts_web_authority_versions.deleted,
      mailboxUnconfirmed: uts_web_authority_versions.mailbox_unconfirmed,
      sourceVersion: uts_web_authority_versions.source_version,
    })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, 'user'),
        eq(uts_web_authority_versions.subject, userId)
      )
    );
  const [holdIntent] =
    authority?.holdRequired && !authority.deleted && !authority.mailboxUnconfirmed
      ? await tx
          .select({
            phase: uts_web_authority_intents.phase,
            recoveryRequired: uts_web_authority_intents.recovery_required,
          })
          .from(uts_web_authority_intents)
          .where(eq(uts_web_authority_intents.subject, userId))
      : [];
  const committedRecoveryIntent =
    holdIntent?.phase === 'committed' && holdIntent.recoveryRequired === true;
  let recoveredHoldMirror = committedRecoveryIntent;
  if (
    authority?.holdRequired &&
    !authority.deleted &&
    !authority.mailboxUnconfirmed &&
    holdIntent === undefined
  ) {
    const deadAuthorityEvent = tx
      .select({ one: sql`1` })
      .from(uts_web_authority_outbox)
      .where(
        and(
          eq(uts_web_authority_outbox.stream, 'user'),
          eq(uts_web_authority_outbox.subject, userId),
          eq(uts_web_authority_outbox.dead_reason, 'credential_recovery_required')
        )
      );
    const refusedImport = tx
      .select({ one: sql`1` })
      .from(uts_account_import_outbox)
      .where(
        and(
          eq(uts_account_import_outbox.user_id, userId),
          eq(uts_account_import_outbox.status, 'conflict'),
          eq(uts_account_import_outbox.last_outcome, 'credential_recovery_required')
        )
      );
    const { rows } = await tx.execute<{ recovered: boolean }>(
      sql`SELECT EXISTS (${deadAuthorityEvent}) OR EXISTS (${refusedImport}) AS recovered`
    );
    recoveredHoldMirror = rows[0]?.recovered === true;
  }
  if (
    authority !== undefined &&
    ((authority.holdRequired && !recoveredHoldMirror) ||
      authority.deleted ||
      authority.mailboxUnconfirmed)
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'The account is hold-enrolled, deleted, or holds an unconfirmed mailbox move. Settle that authority state before clearing.',
    });
  }
  const [removal] = await tx
    .select({ operationId: uts_web_authority_outbox.operation_id })
    .from(uts_web_authority_outbox)
    .where(
      and(
        eq(uts_web_authority_outbox.stream, 'user'),
        eq(uts_web_authority_outbox.subject, userId),
        inArray(uts_web_authority_outbox.kind, [
          'credential-removal',
          'credential-reset',
          'email',
          'workos-relink',
        ]),
        isNull(uts_web_authority_outbox.dead_reason)
      )
    )
    .limit(1);
  if (removal !== undefined) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'A sign-in method change is still queued for this account. Let it settle before clearing, or it would recreate the quarantine.',
    });
  }
  return webAuthorityEnabled() ? (authority?.sourceVersion ?? 0) : 0;
}

// The base guard binds the operation step-up proof to the requested account before this role
// check, so the operator confirms the exact user they are releasing.
const recoveryProcedure = adminProcedure.use(async ({ ctx, next }) => {
  assertPrivilegedPermission('superadmin', ctx.user);
  return next();
});

/**
 * The staff clear of one account's credential-recovery quarantine. UTS is the authority on the
 * quarantine, so it clears first and the Web mirror is repaired only on its success: the dead
 * authority events go, the authority version advances, and the stuck import row reopens so the
 * next drain tick imports the account again.
 */
export const adminUtsRecoveryRouter = createTRPCRouter({
  clear: recoveryProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'user.uts_account.recovery_clear',
        target: inputFieldTarget('user', 'userId'),
      },
    })
    .input(
      z.strictObject({
        userId: z.string().min(1).max(200),
        reason: z.string().trim().min(1).max(500),
        /** The receipt key: a caller retry passes the same id so UTS replays instead of clearing twice. */
        operationId: z.uuid(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      setAdminAuditTarget({ type: 'user', id: input.userId });
      addAdminAuditMetadata({ reason: redactEmailAddressesInAuditText(input.reason) });
      const sourceVersion = await db.transaction(
        tx => readRecoveryPreconditions(tx, input.userId),
        { isolationLevel: 'repeatable read', accessMode: 'read only' }
      );
      const staffAccessToken = await mintOperatorBrowserToken(ctx, {
        scope: UTS_RECOVERY_CLEAR_SCOPE,
        unavailable: recoveryUnavailable,
      });
      const result = await utsCredentialRecoveryOperator.clearCredentialRecovery({
        subject: input.userId,
        sourceVersion,
        operationId: input.operationId,
        staffAccessToken,
      });
      switch (result.outcome) {
        case 'cleared': {
          const sourceVersion = await clearUtsAccountRecoveryInWeb(input.userId, {
            replayed: result.answer.replayed,
          });
          return { outcome: 'cleared' as const, sourceVersion };
        }
        case 'refused':
          throw refusalError(result.error, result.httpStatus);
        case 'block_too_recent':
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: `The account's block is too recent to clear yet. Retry in ${result.retryAfterSeconds} seconds.`,
          });
        case 'unavailable':
          throw recoveryUnavailable();
      }
    }),
});
