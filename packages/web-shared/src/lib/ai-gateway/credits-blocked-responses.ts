import { NextResponse } from 'next/server';
import { APP_URL, FIRST_TOPUP_BONUS_AMOUNT } from '@kilocode/web-shared/lib/constants';
import { summarizeUserPayments } from '@kilocode/web-shared/lib/creditTransactions';
import { isAutoTopUpInFlight } from '@kilocode/web-shared/lib/autoTopUpInFlight';
import { type User } from '@kilocode/db/schema';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';

// Shared 402 low-credit envelope for Kilo clients:
// https://github.com/Kilo-Org/kilocode/blob/d34b562041b5ef823d9f6b4bd96448750576b340/src/core/task/Task.ts#L2868
export function creditsRequiredResponse(
  title: string,
  message: string,
  balance: number | undefined,
  buyCreditsUrl: string
) {
  return NextResponse.json(
    {
      error: { title, message, balance, buyCreditsUrl },
      error_type: ProxyErrorType.usage_limit_exceeded,
    },
    { status: 402 }
  );
}

export async function usageLimitExceededResponse(
  user: User,
  balance?: number,
  organizationBot = false
) {
  // An organization bot key has no payment history of its own, and a member's history is personal:
  // the organization's balance alone decides, so the answer names the organization.
  const payments = organizationBot ? null : await summarizeUserPayments(user.id);

  const title = organizationBot
    ? 'Insufficient Organization Credits'
    : !payments?.payments_count
      ? 'Paid Model - Credits Required'
      : 'Low Credit Warning!';

  const message = organizationBot
    ? 'Add credits to the organization to continue, or switch to a free model'
    : !payments?.payments_count && FIRST_TOPUP_BONUS_AMOUNT > 0
      ? `This is a paid model. To use paid models, you need to add credits. Get $${FIRST_TOPUP_BONUS_AMOUNT} free on your first topup!`
      : 'Add credits to continue, or switch to a free model';

  return creditsRequiredResponse(title, message, balance, APP_URL + '/profile');
}

/**
 * Returned when a paid request is blocked at a non-positive balance while an
 * auto-top-up is in flight. The balance is expected to recover when the
 * `invoice.paid` webhook posts credits, so this is a transient, retryable
 * condition rather than a terminal no-credits state.
 *
 * The message must not contain "credit", "payment", "balance", or "quota":
 * agent runtimes classify those words as a terminal insufficient-credits error.
 */
export function topUpInProgressResponse() {
  const message = 'Your top-up is processing. Please retry in a few seconds.';
  return NextResponse.json(
    {
      error: message,
      error_type: ProxyErrorType.top_up_in_progress,
      message,
    },
    { status: 503, headers: { 'Retry-After': '5' } }
  );
}

/**
 * Builds the response for a request that is blocked because the billing
 * entity has no available balance. If an auto-top-up is in flight, the block is
 * transient and reported as retryable; otherwise it is the terminal
 * low-credits response.
 *
 * A block caused by an exhausted per-user allowance is never retryable: an
 * organization top-up restores the organization balance, not the member's
 * allowance, so the retry would not resolve.
 */
export async function creditsBlockedResponse(params: {
  user: User;
  balance?: number;
  organizationId?: string;
  balanceLimitedByUserAllowance?: boolean;
  /** An organization bot key never reads or resumes a member's own payments or top-up. */
  organizationBot?: boolean;
}) {
  if (params.balanceLimitedByUserAllowance && !params.organizationBot) {
    // A bot can also be blocked by a monthly limit. Only human limits are always daily.
    const { is_bot } = params.user;
    return NextResponse.json(
      {
        error: {
          title: is_bot ? 'Spending Limit Reached' : 'Daily Spending Limit Reached',
          message: is_bot
            ? 'This bot has reached its spending limit for this organization. Contact an organization admin to change the limit.'
            : 'You have reached your daily spending limit for this organization. Daily usage resets at midnight UTC. Contact an organization admin to change your limit.',
          balance: params.balance,
        },
        error_type: ProxyErrorType.usage_limit_exceeded,
      },
      { status: 402 }
    );
  }
  // An organization bot key still reports the organization's own in-flight top-up as retryable;
  // only the member's personal lock is irrelevant to it.
  const inFlight = params.organizationBot
    ? params.organizationId !== undefined &&
      (await isAutoTopUpInFlight({ organizationId: params.organizationId }))
    : await isAutoTopUpInFlight({
        userId: params.user.id,
        organizationId: params.organizationId,
      });
  if (inFlight) {
    return topUpInProgressResponse();
  }
  return await usageLimitExceededResponse(
    params.user,
    params.balance,
    params.organizationBot === true
  );
}
