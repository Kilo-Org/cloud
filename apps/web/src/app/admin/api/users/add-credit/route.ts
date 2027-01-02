import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  GRANT_MSG_ALREADY_APPLIED,
  grantCreditForCategory,
} from '@kilocode/web-shared/lib/promotionalCredits';
import { getPromoCreditCategory } from '@kilocode/web-shared/lib/promoCreditCategories';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, isNull } from 'drizzle-orm';
import { credit_transactions, kilocode_users, type User } from '@kilocode/db/schema';
import { userCanManageCredits } from '@/lib/admin/credit-management';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { invalidateCreditCategoryStatsCache } from '@/lib/admin/credit-category-stats';
import { lockCreditOwners, retireCreditBalance } from '@kilocode/web-shared/lib/creditAdjustments';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import {
  addAdminAuditMetadata,
  adminActionContextFromHeaders,
  auditedAdminRoute,
  redactEmailAddressesInAuditText,
  recordAdminAction,
  setAdminAuditActor,
  setAdminAuditFailureAction,
  setAdminAuditTarget,
  userActionTarget,
  type AdminActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';

// A refusal answers 400, which the audit scope records, or 200 when the caller
// asks for `force_200_response`, which the handler records itself.
export const POST = auditedAdminRoute(
  { kind: 'handler', actions: ['user.credit.grant', 'user.credit.debit'] },
  async (request: NextRequest): Promise<NextResponse<{ error: string } | { message: string }>> => {
    // One body read and one recipient lookup per request, shared by the proof
    // binding and the handler, so the proof names the account this request credits.
    let recipientLookup: Promise<RecipientLookup> | null = null;
    const lookupRecipient = () => (recipientLookup ??= readRecipient(request));
    const { user: operator, authFailedResponse } = await getUserFromAuth({
      adminOnly: true,
      // Runs after the role, network and session checks and before the proof.
      // A caller without credit management names no recipient, so it cannot
      // learn whether an email resolves; an unknown recipient names none either,
      // and the handler refuses both below without writing.
      requestTarget: async currentUser => {
        if (!userCanManageCredits(currentUser)) return { kind: 'user', id: null };
        const { recipient } = await lookupRecipient();
        return { kind: 'user', id: recipient?.id ?? null };
      },
    });
    if (authFailedResponse) return authFailedResponse;
    setAdminAuditActor(operator);
    if (!userCanManageCredits(operator)) {
      return NextResponse.json({ error: 'Credit management access required' }, { status: 403 });
    }

    const auditContext = adminActionContextFromHeaders(operator, request.headers);
    const lookup = await lookupRecipient();
    if (!lookup.ok) throw lookup.error;
    const requestData = lookup.requestData;
    const force200 = request.nextUrl.searchParams.get('force_200_response') === 'true';
    const rawAmount = requestData?.amount_usd ?? requestData?.creditAmount;
    const amount_usd = typeof rawAmount === 'number' ? rawAmount : undefined;
    const auditAction = (amount_usd ?? 0) < 0 ? 'user.credit.debit' : 'user.credit.grant';
    addAdminAuditMetadata({ adjustment: auditAction });
    setAdminAuditFailureAction(auditAction);
    let auditTarget: AdminActionTarget | null = null;
    async function warnAndCreateErrorResponse(message: string) {
      console.warn(redactEmailAddressesInAuditText(message));
      if (force200) {
        await recordAdminAction(auditContext, {
          action: auditAction,
          outcome: 'failure',
          errorCode: '400',
          target: auditTarget,
          message: 'Credit adjustment refused',
          metadata: { forced200: true },
        });
      }
      return NextResponse.json({ error: message }, { status: force200 ? 200 : 400 });
    }
    const target = lookup.target;
    const email = requestData?.email;
    let recipientLabel: string;

    if (target.kind === 'id') {
      if (!target.valid) return warnAndCreateErrorResponse('Invalid kilo_user_id parameter');
      recipientLabel = target.id;
    } else {
      if (typeof email !== 'string') {
        return warnAndCreateErrorResponse('Invalid email parameter');
      }
      recipientLabel = email;
    }

    const user = lookup.recipient;
    if (!user) {
      return warnAndCreateErrorResponse(
        target.kind === 'id'
          ? `User with id ${recipientLabel} not found in database`
          : `User with email ${recipientLabel} not found in database`
      );
    }
    auditTarget = userActionTarget(user.id);
    setAdminAuditTarget(auditTarget);
    if (isBlockedAccount(user)) {
      return warnAndCreateErrorResponse(
        target.kind === 'id'
          ? `User with id ${user.id} is blocked`
          : `User with email ${recipientLabel} is blocked`
      );
    }
    const rawCreditCategory = requestData?.credit_category ?? requestData?.idempotencyKey;
    const credit_category = typeof rawCreditCategory === 'string' ? rawCreditCategory : undefined;
    if (!credit_category) {
      return warnAndCreateErrorResponse('Credit category is required');
    }
    const rawCreditKind = requestData?.creditKind ?? 'promotional';
    if (rawCreditKind !== 'paid' && rawCreditKind !== 'promotional') {
      return warnAndCreateErrorResponse('Invalid credit kind');
    }
    const creditKind: 'paid' | 'promotional' = rawCreditKind;
    const rawNeverExpire = requestData?.never_expire;
    if (rawNeverExpire !== undefined && typeof rawNeverExpire !== 'boolean') {
      return warnAndCreateErrorResponse('never_expire must be a boolean');
    }
    const neverExpire = rawNeverExpire === true;
    const ignoresPromotionalExpiry = creditKind === 'promotional' && neverExpire;
    const rawCreditExpiryDate = requestData?.credit_expiry_date ?? requestData?.creditExpiryDate;
    const credit_expiry_date =
      typeof rawCreditExpiryDate === 'string' ? rawCreditExpiryDate : undefined;
    if (creditKind === 'promotional' && !ignoresPromotionalExpiry && credit_expiry_date) {
      const expiryTime = new Date(credit_expiry_date).getTime();
      if (Number.isNaN(expiryTime)) {
        return warnAndCreateErrorResponse('Credit expiry date is not a valid date');
      }
      // Negative grants (debits) never store an expiry, so their supplied date has no effect.
      if (amount_usd == null || amount_usd > 0) {
        if (expiryTime <= Date.now()) {
          // A replay of an idempotent category writes nothing, so the expiry rule
          // does not apply to it. These are the terms of the partial unique index
          // that makes the grant insert conflict.
          const category = await getPromoCreditCategory(credit_category);
          if (category?.is_idempotent) {
            const [existing] = await db
              .select({ id: credit_transactions.id })
              .from(credit_transactions)
              .where(
                and(
                  eq(credit_transactions.kilo_user_id, user.id),
                  eq(credit_transactions.credit_category, credit_category),
                  eq(credit_transactions.check_category_uniqueness, true)
                )
              )
              .limit(1);
            if (existing) {
              return warnAndCreateErrorResponse(
                `Code ${credit_category} ${GRANT_MSG_ALREADY_APPLIED} to ${target.kind === 'id' ? user.id : recipientLabel}.`
              );
            }
          }
          return warnAndCreateErrorResponse('Credit expiry date must be in the future');
        }
      }
    }
    const requested_expiry_hours = requestData?.expiry_hours ?? requestData?.creditExpiryHours;
    // A negative hour count would store an expiry before the current instant,
    // and the ledger must not show an expiry in the past. A debit does not store
    // the supplied expiry, so its supplied hours have no effect here.
    if (
      creditKind === 'promotional' &&
      !ignoresPromotionalExpiry &&
      requested_expiry_hours != null &&
      (amount_usd == null || amount_usd > 0)
    ) {
      const hours: unknown = requested_expiry_hours;
      // An unparseable count cannot be trusted, and a negative one would store an
      // expiry before the current instant. Report each cause on its own.
      if (typeof hours !== 'number' || !Number.isFinite(hours)) {
        return warnAndCreateErrorResponse('Expiry hours must be a number');
      }
      if (hours < 0) {
        return warnAndCreateErrorResponse('Expiry hours must not be negative');
      }
    }
    const rawDescription = requestData?.description ?? requestData?.creditDescription;
    const description = typeof rawDescription === 'string' ? rawDescription : undefined;
    const options = {
      amount_usd,
      creditKind,
      description,
      credit_expiry_date:
        creditKind === 'promotional' && !ignoresPromotionalExpiry && credit_expiry_date
          ? new Date(credit_expiry_date)
          : undefined,
      expiry_hours:
        creditKind === 'promotional' &&
        !ignoresPromotionalExpiry &&
        typeof requested_expiry_hours === 'number'
          ? requested_expiry_hours
          : undefined,
      never_expire: neverExpire,
      credit_category: credit_category,
      counts_as_selfservice: false,
      created_by_kilo_user_id: operator.id,
    };
    if (options.amount_usd !== undefined && options.amount_usd < 0) {
      const category = await getPromoCreditCategory(credit_category);
      if (!category) return warnAndCreateErrorResponse(`Category ${credit_category} not found`);
      // Only operator-facing debit categories; system ledger categories such as credits_expired are written by their own flows.
      if (!category.expect_negative_amount || !category.adminUI_label) {
        return warnAndCreateErrorResponse(
          `Category ${credit_category} does not allow admin debits`
        );
      }
      const owner = { type: 'user' as const, id: user.id };
      const applied = await db.transaction(async tx => {
        // The owner lock serializes replays, so the idempotency check below cannot race a concurrent debit.
        await lockCreditOwners(tx, [owner]);
        if (category.is_idempotent) {
          const [existing] = await tx
            .select({ id: credit_transactions.id })
            .from(credit_transactions)
            .where(
              and(
                eq(credit_transactions.kilo_user_id, user.id),
                isNull(credit_transactions.organization_id),
                eq(credit_transactions.credit_category, credit_category)
              )
            )
            .limit(1);
          if (existing) return false;
        }
        await retireCreditBalance(tx, {
          owner,
          actorId: operator.id,
          creditCategory: credit_category,
          description: options.description ?? 'Admin credit debit',
          amountMicrodollars: -toMicrodollars(options.amount_usd ?? 0),
        });
        return true;
      });
      if (!applied) {
        // lockCreditOwners reconciles overdue credit lots into credits_expired
        // before the idempotent replay check refuses the debit.
        invalidateCreditCategoryStatsCache('credits_expired');
        return warnAndCreateErrorResponse(
          `Code ${credit_category} ${GRANT_MSG_ALREADY_APPLIED} to ${target.kind === 'id' ? user.id : recipientLabel}.`
        );
      }
      invalidateCreditCategoryStatsCache(credit_category);
      await recordAdminAction(auditContext, {
        action: 'user.credit.debit',
        target: auditTarget,
        message: 'Applied an admin credit debit',
        metadata: { amountUsd: options.amount_usd, creditCategory: credit_category },
      });
      return NextResponse.json({
        message: 'Credit debit applied',
        creditsAmount: options.amount_usd,
      });
    }
    const result = await grantCreditForCategory(user, options);
    const effectiveExpiryDate = result.success
      ? (result.expiry_date ?? null)
      : (options.credit_expiry_date?.toISOString() ?? null);
    const effectiveNeverExpire = ignoresPromotionalExpiry && !effectiveExpiryDate;

    console.log(
      redactEmailAddressesInAuditText(
        [
          result.success ? '[SUCCESS]' : '[FAILURE]',
          `Recipient user id: ${user.id}`,
          `Credit amount: $${options.amount_usd}`,
          `Credit expiry date: ${
            effectiveExpiryDate ?? (effectiveNeverExpire ? '<never expire>' : '<no expiry>')
          }`,
          `Expiry hours: ${
            effectiveNeverExpire
              ? '<never expire>'
              : options.expiry_hours != null
                ? options.expiry_hours
                : effectiveExpiryDate
                  ? '<from expiry date>'
                  : '<no expiry hours>'
          }`,
          `Credit Category: ${options.credit_category ?? '<no credit category>'}`,
          `Message: ${result.message}`,
        ].join(' | ')
      )
    );

    if (!result.success) {
      // The grant transaction may have reconciled overdue credit lots into
      // credits_expired before an idempotent insert conflict refused the grant.
      invalidateCreditCategoryStatsCache('credits_expired');
      return warnAndCreateErrorResponse(result.message);
    }

    invalidateCreditCategoryStatsCache(credit_category);
    await recordAdminAction(auditContext, {
      action: 'user.credit.grant',
      target: auditTarget,
      message: 'Granted credits',
      metadata: {
        amountUsd: result.amount_usd,
        creditKind,
        creditCategory: credit_category,
      },
    });
    return NextResponse.json({
      message: result.message,
      creditsAmount: result.amount_usd,
    });
  }
);

type RecipientTarget = { kind: 'id'; id: string; valid: boolean } | { kind: 'email' };

type RecipientLookup =
  | {
      ok: true;
      requestData: Record<string, unknown> | null;
      recipient: User | undefined;
      target: RecipientTarget;
    }
  | { ok: false; error: unknown; recipient: undefined };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read the body and the account it names. An unreadable body is kept, not
 * thrown, so the proof binding never turns it into STEP_UP_UNAVAILABLE; the
 * handler rethrows it after admission as before.
 */
async function readRecipient(request: NextRequest): Promise<RecipientLookup> {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch (error) {
    return { ok: false, error, recipient: undefined };
  }
  if (!isRecord(rawBody)) {
    return { ok: true, requestData: null, recipient: undefined, target: { kind: 'email' } };
  }
  const requestData = rawBody;
  if (Object.hasOwn(requestData, 'kilo_user_id') && requestData.kilo_user_id !== undefined) {
    const rawKiloUserId = requestData.kilo_user_id;
    if (typeof rawKiloUserId !== 'string' || rawKiloUserId.trim().length === 0) {
      return {
        ok: true,
        requestData,
        recipient: undefined,
        target: {
          kind: 'id',
          id: typeof rawKiloUserId === 'string' ? rawKiloUserId : '',
          valid: false,
        },
      };
    }
    const kiloUserId = rawKiloUserId;
    const recipient = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, kiloUserId),
    });
    return {
      ok: true,
      requestData,
      recipient,
      target: { kind: 'id', id: kiloUserId, valid: true },
    };
  }
  const email: unknown = requestData.email;
  if (typeof email !== 'string') {
    return { ok: true, requestData, recipient: undefined, target: { kind: 'email' } };
  }
  const recipient = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.google_user_email, email),
  });
  return { ok: true, requestData, recipient, target: { kind: 'email' } };
}
