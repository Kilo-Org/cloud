import { type NextRequest, NextResponse } from 'next/server';

import { referral_codes } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  IMPACT_ADVOCATE_VERIFIED_ACCESS_TOKEN_TTL_SECONDS,
  getImpactAdvocateProgramKeyForProduct,
  getImpactAdvocateWidgetId,
  issueImpactAdvocateVerifiedAccessToken,
} from '@/lib/impact/advocate';
import {
  countryCodeFromHeaders,
  localeFromHeaders,
  queueImpactAdvocateSelfRegistration,
} from '@/lib/impact/referral';
import { ImpactReferralProduct } from '@kilocode/db/schema-types';

/**
 * Internal Kilo referral code (kept for legacy/internal attribution flows in
 * `referral_codes`). This is intentionally NOT linked to
 * `impact_advocate_participants.opaque_referral_identifier` anymore — that
 * column is now reserved for the SaaSquatch-issued referral code so the
 * conversion lifecycle's referrer-resolution lookup actually works.
 */
async function ensureInternalReferralCode(userId: string): Promise<void> {
  await db
    .insert(referral_codes)
    .values({ kilo_user_id: userId, code: crypto.randomUUID() })
    .onConflictDoNothing({ target: [referral_codes.kilo_user_id] });
}

// Kilo Pass is the only live Advocate referral program; `kiloclaw` is rejected
// rather than silently served a Kilo Pass token.
function parseRequestedProduct(request: NextRequest): ImpactReferralProduct | null {
  const product = request.nextUrl.searchParams.get('product')?.trim();
  if (!product) return ImpactReferralProduct.KiloPass;
  if (product === ImpactReferralProduct.KiloPass) return ImpactReferralProduct.KiloPass;
  return null;
}

export async function GET(request: NextRequest) {
  const { user, authFailedResponse } = await getUserFromSessionForCredentialIssuance({
    requestHeaders: request.headers,
  });
  if (authFailedResponse) {
    return authFailedResponse;
  }

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (user.is_bot) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const product = parseRequestedProduct(request);
  if (!product) {
    return NextResponse.json({ error: 'Unsupported Impact Advocate product' }, { status: 400 });
  }
  const programKey = getImpactAdvocateProgramKeyForProduct(product);

  const now = new Date();
  const token = await issueImpactAdvocateVerifiedAccessToken(user, now, { programKey });
  if (!token) {
    return NextResponse.json({ error: 'Impact Advocate is not configured' }, { status: 503 });
  }

  const expiresIn = IMPACT_ADVOCATE_VERIFIED_ACCESS_TOKEN_TTL_SECONDS;
  const expiresAt = new Date((Math.floor(now.getTime() / 1000) + expiresIn) * 1000).toISOString();

  try {
    // Both writes touch disjoint tables and have no data dependency, so run
    // them concurrently. Mirror the user into SaaSquatch as an advocate so
    // they become discoverable when their referees convert. The dispatcher
    // reads the SaaSquatch-issued code out of the response and persists it as
    // `participants.opaque_referral_identifier`. Idempotent across repeat
    // page loads via dedupe key.
    await Promise.all([
      ensureInternalReferralCode(user.id),
      queueImpactAdvocateSelfRegistration({
        programKey,
        user,
        locale: localeFromHeaders(request.headers),
        countryCode: countryCodeFromHeaders(request.headers),
      }),
    ]);
  } catch (error) {
    console.error('[impact-advocate-token] failed to prepare referral sharing identity', {
      userId: user.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Referral sharing is temporarily unavailable' },
      { status: 503 }
    );
  }

  return NextResponse.json(
    {
      token,
      widgetId: getImpactAdvocateWidgetId({ programKey }),
      expiresAt,
      expiresIn,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
