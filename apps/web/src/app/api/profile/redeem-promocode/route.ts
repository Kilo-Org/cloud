import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { redeemSelfServicePromoCode } from '@kilocode/web-shared/lib/promotionalCredits';
import type { PromoRedemptionErrorCode } from '@kilocode/web-shared/lib/promo-redemption-error-codes';

export type RedemptionResult = {
  message: string;
  creditAmount: number;
  expiryDate?: string;
};

export async function POST(
  request: NextRequest
): Promise<
  NextResponse<{ error: string; errorCode?: PromoRedemptionErrorCode } | RedemptionResult>
> {
  // Redeeming changes credits: a UTS token needs a live session, so no PAT can redeem.
  const { user, authFailedResponse } = await getUserFromAuth({
    adminOnly: false,
    uts: { scope: KILO_API_UTS_SCOPES.creditsRedeem, requiresSession: true },
  });

  if (authFailedResponse) return authFailedResponse;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON in request body' }, { status: 400 });
  }

  const credit_category =
    typeof body === 'object' && body !== null && !Array.isArray(body) && 'credit_category' in body
      ? body.credit_category
      : undefined;

  if (!credit_category || typeof credit_category !== 'string') {
    return NextResponse.json({ error: 'Promotional code is required' }, { status: 400 });
  }

  const result = await redeemSelfServicePromoCode(user, credit_category);

  if (result.success) {
    return NextResponse.json({
      message: result.message,
      creditAmount: result.creditAmount,
      expiryDate: result.expiryDate,
    });
  } else {
    console.log('Self-service promo redemption failed', {
      credit_category,
      kilo_user_id: user.id,
      error: result.message,
    });
    return NextResponse.json(
      { error: result.message, ...(result.errorCode ? { errorCode: result.errorCode } : {}) },
      { status: 400 }
    );
  }
}
