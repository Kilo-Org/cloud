import type { PaidCreditTerms } from '@kilocode/web-shared/lib/paidCreditPolicy';
import type { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import type Stripe from 'stripe';

export type KiloPassHostingCheckoutMetadata = {
  plan: 'standard' | 'commit';
  instanceId: string;
  priceVersion: string;
};

type KiloPassProductMetadataValues = {
  tier: KiloPassTier;
  cadence: KiloPassCadence;
  paidCreditPolicy: PaidCreditTerms;
  hosting?: KiloPassHostingCheckoutMetadata;
};

/**
 * Single source of truth for product metadata: every field emitted into a Kilo Pass checkout
 * session's metadata is also compared when deciding whether an open session can be reused.
 * Identity and attribution fields (type, kiloUserId, affiliateTrackingId) are intentionally absent
 * so they never affect product matching.
 */
const productMetadataReaders = {
  tier: values => values.tier,
  cadence: values => values.cadence,
  kiloclawHostingPlan: values => values.hosting?.plan,
  kiloclawInstanceId: values => values.hosting?.instanceId,
  kiloclawPriceVersion: values => values.hosting?.priceVersion,
  paid_credit_policy: values => values.paidCreditPolicy,
} satisfies Record<string, (values: KiloPassProductMetadataValues) => string | undefined>;

type ProductMetadataKey = keyof typeof productMetadataReaders;

function buildProductMetadata(values: KiloPassProductMetadataValues): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const key of Object.keys(productMetadataReaders) as ProductMetadataKey[]) {
    const value = productMetadataReaders[key](values);
    if (value !== undefined) metadata[key] = value;
  }
  return metadata;
}

export function buildKiloPassCheckoutMetadata(params: {
  kiloUserId: string;
  tier: KiloPassTier;
  cadence: KiloPassCadence;
  affiliateTrackingId: string;
  paidCreditPolicy: PaidCreditTerms;
  hosting?: KiloPassHostingCheckoutMetadata;
}): Stripe.Metadata {
  return {
    type: 'kilo-pass',
    kiloUserId: params.kiloUserId,
    affiliateTrackingId: params.affiliateTrackingId,
    ...buildProductMetadata({
      tier: params.tier,
      cadence: params.cadence,
      paidCreditPolicy: params.paidCreditPolicy,
      hosting: params.hosting,
    }),
  };
}

export function checkoutSessionMatchesProductMetadata(
  sessionMetadata: Stripe.Metadata | null | undefined,
  requestedMetadata: Stripe.MetadataParam
): boolean {
  return (Object.keys(productMetadataReaders) as ProductMetadataKey[]).every(
    key => sessionMetadata?.[key] === requestedMetadata[key]
  );
}
