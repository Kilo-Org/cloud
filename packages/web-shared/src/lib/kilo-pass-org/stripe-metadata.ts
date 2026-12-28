import 'server-only';

import type {
  KiloPassCadenceValue,
  KiloPassTierValue,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { parseKiloPassCadence, parseKiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import type Stripe from 'stripe';

export const ORGANIZATION_KILO_PASS_METADATA_TYPE = 'kilo-pass-org';

export type OrganizationKiloPassMetadata = {
  type: typeof ORGANIZATION_KILO_PASS_METADATA_TYPE;
  organizationId: string;
  kiloUserId: string;
  tier: KiloPassTierValue;
  cadence: KiloPassCadenceValue;
};

export function getOrganizationKiloPassMetadata(
  metadata: Stripe.Metadata | null | undefined
): OrganizationKiloPassMetadata | null {
  if (metadata?.type !== ORGANIZATION_KILO_PASS_METADATA_TYPE) return null;
  const { organizationId, kiloUserId } = metadata;
  const tier = parseKiloPassTier(metadata.tier);
  const cadence = parseKiloPassCadence(metadata.cadence);
  if (!organizationId || !kiloUserId || !tier || !cadence) return null;
  return { type: ORGANIZATION_KILO_PASS_METADATA_TYPE, organizationId, kiloUserId, tier, cadence };
}
