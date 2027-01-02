import type {
  KiloPassCadence,
  KiloPassOrgAgreementState,
  KiloPassOrgBonusState,
  KiloPassOrgConditionKind,
  KiloPassOrgTerms,
  KiloPassTierValue,
} from '@kilocode/app-shared/commerce';

export type OrgKiloPassTier = KiloPassTierValue;
export type OrgKiloPassCadence = `${KiloPassCadence}`;
export type OrgKiloPassCommercialState = KiloPassOrgAgreementState;
export type OrgKiloPassBonusState = KiloPassOrgBonusState;

export type OrgKiloPassTerms = KiloPassOrgTerms;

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
  kind: KiloPassOrgConditionKind;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  actionBusy?: boolean;
};
