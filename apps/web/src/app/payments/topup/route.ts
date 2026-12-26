import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findOrganizationPayerFamily } from '@kilocode/worker-utils/account-access';
import type { Organization } from '@kilocode/db/schema';
import { isForgeableCookieSubmission } from '@/lib/auth/same-origin';
import { getStripeTopUpCheckoutUrl } from '@/lib/stripe';
import {
  APP_URL,
  MAXIMUM_TOP_UP_AMOUNT,
  MINIMUM_TOP_UP_AMOUNT,
} from '@kilocode/web-shared/lib/constants';
import { getSafeReturnUrlPath } from '@/lib/payment-return-url';
import { captureException } from '@sentry/nextjs';
import { getOrCreateStripeCustomerIdForOrganization } from '@/lib/organizations/organization-billing';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { clientIpFromHeaders } from '@kilocode/web-shared/lib/admin/admin-access-log';
import {
  ipCountryFromHeaders,
  ja4FromHeaders,
} from '@kilocode/web-shared/lib/bouncer/credit-events';
import {
  CHARGE_GATE_BLOCKED_MESSAGE,
  decideCheckoutCharge,
} from '@kilocode/web-shared/lib/bouncer/charge-gate';

/**
 * NOTE: Crypto payment support (Coinbase Commerce) was removed in January 2026.
 * This route now only supports Stripe payments.
 */
type AmountValidationResult =
  | { success: true; amount: number | undefined }
  | { success: false; error: string };

function validateAmount(amountParam: string | null): AmountValidationResult {
  if (!amountParam) {
    return { success: true, amount: undefined }; // No amount provided, allow default price
  }

  const amountInDollars = parseInt(amountParam);
  if (isNaN(amountInDollars) || amountInDollars <= 0) {
    return { success: false, error: 'Invalid amount. Must be a positive number.' };
  }

  if (amountInDollars < MINIMUM_TOP_UP_AMOUNT || amountInDollars > MAXIMUM_TOP_UP_AMOUNT) {
    return {
      success: false,
      error: `Amount must be between $${MINIMUM_TOP_UP_AMOUNT} and $${MAXIMUM_TOP_UP_AMOUNT}`,
    };
  }

  return { success: true, amount: amountInDollars };
}

export async function POST(request: NextRequest): Promise<NextResponse<unknown>> {
  if (isForgeableCookieSubmission(request)) {
    return NextResponse.json({ error: 'Cross-origin request refused' }, { status: 403 });
  }

  const auth = await getUserFromAuth({ adminOnly: false });
  const { user: currentUser, signedOrganizationId } = auth;
  const kiloUserId = currentUser?.id;
  if (!kiloUserId) return NextResponse.redirect(new URL('/users/sign_in', APP_URL));

  const { searchParams } = new URL(request.url);
  const origin = searchParams.get('origin') === 'extension' ? 'extension' : 'web';

  // Reject crypto payments (discontinued January 2026)
  if (searchParams.get('crypto') === 'true') {
    return NextResponse.json(
      { error: 'Cryptocurrency payments are no longer supported. Please use a credit card.' },
      { status: 410 }
    );
  }

  const amountParam = searchParams.get('amount');
  const validationResult = validateAmount(amountParam);
  if (!validationResult.success) {
    return NextResponse.json({ error: validationResult.error }, { status: 400 });
  }

  // validate org id
  const organizationId = searchParams.get('organization-id');
  if (organizationId && typeof organizationId !== 'string') {
    return NextResponse.json({ error: 'Invalid org id' }, { status: 400 });
  }

  let accountCreatedAt: Date | string = currentUser.created_at;
  let accountUsedMicrodollars = currentUser.microdollars_used;
  let authorizedOrganization: Organization | undefined;
  let organizationStripeCustomerId: string | null = null;
  let payerFamily: Awaited<ReturnType<typeof findOrganizationPayerFamily>> | undefined;
  if (organizationId) {
    // Payments are on the support never-list: only a real (direct or inherited)
    // billing role may start a checkout for an organization, so no Kilo admin
    // bypass exists to audit.
    const orgContext = await getAuthorizedOrgContext(organizationId, ORGANIZATION_BILLING_ROLES, {
      requestMethod: request.method,
      membershipOnly: true,
      resolvedAuth: auth,
    });
    if (!orgContext.success) {
      return orgContext.nextResponse;
    }
    authorizedOrganization = orgContext.data.organization;
    accountCreatedAt = authorizedOrganization.created_at;
    accountUsedMicrodollars = authorizedOrganization.microdollars_used;
    payerFamily = await findOrganizationPayerFamily(db, organizationId);
    organizationStripeCustomerId = authorizedOrganization.stripe_customer_id;
  } else {
    if (signedOrganizationId !== undefined) {
      return NextResponse.json(
        { error: 'org_mismatch' },
        { status: 403, headers: { 'cache-control': 'no-store' } }
      );
    }
  }

  const cancelPathRaw = searchParams.get('cancel-path');
  const cancelPath = cancelPathRaw ? getSafeReturnUrlPath(cancelPathRaw) : null;

  // Refuse before Stripe creates a customer or a session when bouncer blocks this payer's charges.
  const chargeVerdict = await decideCheckoutCharge({
    userId: currentUser.id,
    organizationId,
    flow: 'topup',
    ip: clientIpFromHeaders(request.headers),
    ja4: ja4FromHeaders(request.headers),
    ...(organizationId ? { payerFamily } : {}),
  });
  if (chargeVerdict?.enforced) {
    return NextResponse.json({ error: CHARGE_GATE_BLOCKED_MESSAGE }, { status: 403 });
  }

  const stripeCustomerId = organizationId
    ? (organizationStripeCustomerId ??
      (await getOrCreateStripeCustomerIdForOrganization(organizationId, undefined, {
        organization: authorizedOrganization,
        payerFamily,
      })))
    : currentUser.stripe_customer_id;

  const url = await getStripeTopUpCheckoutUrl(
    currentUser.id,
    stripeCustomerId,
    validationResult.amount as number,
    origin,
    organizationId,
    cancelPath,
    {
      accountCreatedAt,
      accountUsedMicrodollars,
      ip: clientIpFromHeaders(request.headers),
      ipCountry: ipCountryFromHeaders(request.headers),
      ja4: ja4FromHeaders(request.headers),
    },
    payerFamily
  );

  if (!url) {
    captureException(new Error('Failed to create checkout session'), {
      extra: {
        userId: currentUser.id,
        organizationId,
        amount: validationResult.amount,
      },
    });
    return NextResponse.json({ error: 'Failed to create checkout session' }, { status: 500 });
  }

  return NextResponse.redirect(url, { status: 303 });
}
