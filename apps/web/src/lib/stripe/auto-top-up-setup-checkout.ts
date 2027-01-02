import 'server-only';
import type Stripe from 'stripe';
import { getPaidCreditTerms } from '@kilocode/web-shared/lib/paidCreditPolicy.server';
import {
  createTopUpCheckoutSession,
  mergeServiceFeeCommercialMetadata,
  prepareTopUpCheckoutFee,
  type CheckoutServiceFeeFlow,
} from '@kilocode/web-shared/lib/service-fees/checkout';
import { createTopUpServiceFeeDependencies } from '@kilocode/web-shared/lib/service-fees/drizzle-store';

export type CreateAutoTopUpSetupSessionParams = {
  client: Stripe;
  flow: Extract<
    CheckoutServiceFeeFlow,
    'organization_auto_top_up_setup' | 'personal_auto_top_up_setup'
  >;
  kiloUserId: string;
  stripeCustomerId: string;
  amountCents: number;
  organizationId?: string;
  metadata: Record<string, string>;
  paymentIntentMetadata: Record<string, string>;
  productData: { name: string; description: string };
  successUrl: string;
  cancelUrl: string;
};

export async function createAutoTopUpSetupSession(
  params: CreateAutoTopUpSetupSessionParams
): Promise<string | null> {
  const paidCreditTerms = getPaidCreditTerms('stripe');
  const feeDeps = createTopUpServiceFeeDependencies(params.client);
  const prepared = await prepareTopUpCheckoutFee({
    flow: params.flow,
    principalMinor: params.amountCents,
    kiloUserId: params.kiloUserId,
    organizationId: params.organizationId,
    stripeCustomerId: params.stripeCustomerId,
    taxPrincipal: { kind: 'inline' },
    deps: feeDeps,
  });

  const checkoutSession = await createTopUpCheckoutSession({
    prepared,
    buildSessionParams: feeLine => ({
      mode: 'payment',
      ...(paidCreditTerms === 'one_year' && {
        custom_text: {
          submit: {
            message:
              'Purchased credits expire one year after purchase. Existing credits keep their current terms. Promotional and bonus credits may expire sooner.',
          },
        },
      }),
      customer: params.stripeCustomerId,
      billing_address_collection: 'required',
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: params.productData,
            unit_amount: params.amountCents,
          },
          quantity: 1,
        },
        ...(feeLine ? [feeLine] : []),
      ],
      invoice_creation: {
        enabled: true,
      },
      customer_update: {
        name: 'auto',
        address: 'auto',
      },
      tax_id_collection: {
        enabled: true,
        required: 'never',
      },
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      metadata: mergeServiceFeeCommercialMetadata(
        {
          kiloUserId: params.kiloUserId,
          paid_credit_policy: paidCreditTerms,
          ...params.metadata,
        },
        prepared.commercialMetadata
      ),
      payment_intent_data: {
        metadata: mergeServiceFeeCommercialMetadata(
          {
            kiloUserId: params.kiloUserId,
            amountCents: String(params.amountCents),
            paid_credit_policy: paidCreditTerms,
            ...params.paymentIntentMetadata,
          },
          prepared.commercialMetadata
        ),
        setup_future_usage: 'off_session',
      },
      expand: ['line_items.data.price.product'],
    }),
    createSession: sessionParams => params.client.checkout.sessions.create(sessionParams),
    deps: feeDeps,
  });

  return typeof checkoutSession.url === 'string' ? checkoutSession.url : null;
}
