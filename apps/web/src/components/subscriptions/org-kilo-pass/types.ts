import type {
  KiloPassCadence,
  KiloPassOrgAgreementState,
  KiloPassTierValue,
} from '@kilocode/app-shared/commerce';

export type OrgKiloPassTier = KiloPassTierValue;
export type OrgKiloPassCadence = `${KiloPassCadence}`;
export type OrgKiloPassCommercialState = KiloPassOrgAgreementState;
export type OrgKiloPassBonusState =
  | 'locked'
  | 'unlocked'
  | 'upfront_granted'
  | 'expired'
  | 'missed';

/**
 * Versioned display terms for one organization Pass tier. The summary, setup,
 * and detail API outputs each carry these so the UI renders the agreed terms
 * rather than deriving them from the tier key.
 */
export type OrgKiloPassTerms = {
  tier: OrgKiloPassTier;
  tierName: string;
  pricePerPassUsd: number;
  baseCreditsPerPassUsd: number;
  bonusCreditsPerPassUsd: number;
  unlockSpendPerPassUsd: number;
  bonusMode: 'after_base' | 'upfront';
};

export type OrgKiloPassAllocation = {
  organizationId: string;
  organizationName: string;
  kind: 'parent' | 'child';
  passCount: number;
  hasProratedCredits?: boolean;
  baseCreditsUsd?: number;
  qualifyingSpendUsd?: number;
  unlockTargetUsd?: number;
  bonusCreditsUsd?: number;
  bonusState?: OrgKiloPassBonusState;
};

export type OrgKiloPassCondition = {
  kind: 'manual' | 'blocked' | 'overallocated' | 'failed' | 'payment_review';
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  actionBusy?: boolean;
};
