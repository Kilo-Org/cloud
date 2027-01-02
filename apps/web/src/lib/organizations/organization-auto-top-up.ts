import 'server-only';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { formatCents } from '@/lib/utils';
import {
  DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS,
  DEFAULT_ORG_AUTO_TOP_UP_THRESHOLD_CENTS,
  ORG_AUTO_TOP_UP_SETUP_METADATA_TYPE,
} from '@kilocode/web-shared/lib/autoTopUpConstants';
import type { OrganizationPayerFamily } from '@kilocode/worker-utils/account-access';
import { createAutoTopUpSetupSession } from '@/lib/stripe/auto-top-up-setup-checkout';
import { getOrganizationPaymentTrustMetadata } from './organization-billing';

/**
 * Creates a Stripe checkout session for organization auto-top-up setup.
 * Similar to user auto-top-up but with organization metadata.
 */
export async function createOrgAutoTopUpSetupCheckoutSession(
  kiloUserId: string,
  organizationId: string,
  stripeCustomerId: string,
  amountCents: number = DEFAULT_ORG_AUTO_TOP_UP_AMOUNT_CENTS,
  thresholdCents: number = DEFAULT_ORG_AUTO_TOP_UP_THRESHOLD_CENTS,
  payerFamily?: OrganizationPayerFamily | null | undefined
): Promise<string | null> {
  const amountLabel = formatCents(amountCents);
  const thresholdLabel = formatCents(thresholdCents);
  const client = await getStripeClient();
  const trustMetadata = await getOrganizationPaymentTrustMetadata(organizationId, payerFamily);

  return createAutoTopUpSetupSession({
    client,
    flow: 'organization_auto_top_up_setup',
    kiloUserId,
    organizationId,
    stripeCustomerId,
    amountCents,
    metadata: {
      type: ORG_AUTO_TOP_UP_SETUP_METADATA_TYPE,
      organizationId,
      ...trustMetadata,
    },
    paymentIntentMetadata: {
      type: ORG_AUTO_TOP_UP_SETUP_METADATA_TYPE,
      organizationId,
      thresholdCents: String(thresholdCents),
      ...trustMetadata,
    },
    productData: {
      name: 'Organization Credit Top-Up with Auto-Refill Setup',
      description: `Initial ${amountLabel} top-up. Your card will be saved for automatic ${amountLabel} top ups when balance drops below ${thresholdLabel}.`,
    },
    successUrl: `${APP_URL}/organizations/${organizationId}/payment-details?auto_topup_setup=success`,
    cancelUrl: `${APP_URL}/organizations/${organizationId}/payment-details?auto_topup_setup=cancelled`,
  });
}
