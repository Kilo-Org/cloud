import type { inferRouterOutputs } from '@trpc/server';
import {
  classifyKiloPassOrgProcessingCondition,
  type KiloPassOrgConditionKind,
} from '@kilocode/app-shared/commerce';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import type { RootRouter } from '@/routers/root-router';
import type {
  OrgKiloPassAllocation,
  OrgKiloPassCadence,
  OrgKiloPassCondition,
  OrgKiloPassTerms,
  OrgKiloPassTier,
} from './types';

type RouterOutputs = inferRouterOutputs<RootRouter>;
type ProcessingCondition =
  RouterOutputs['organizations']['kiloPass']['summary']['processingCondition'];
type CurrentAllocationResult =
  RouterOutputs['organizations']['kiloPass']['detail']['currentAllocations'][number];

const CONDITION_COPY: Record<KiloPassOrgConditionKind, { title: string; description: string }> = {
  manual: {
    title: 'Pass processing needs attention',
    description: 'Kilo is reviewing the next Credit period. Current Credits are unaffected.',
  },
  overallocated: {
    title: 'Pass assignments exceed available passes',
    description: 'Update the next pass assignments before the next Credit period can begin.',
  },
  blocked: {
    title: 'Pass processing is blocked',
    description: 'Review the next pass assignments before the next Credit period can begin.',
  },
  failed: {
    title: 'Credit processing is delayed',
    description: 'Kilo is retrying automatically. No action is needed right now.',
  },
  payment_review: {
    title: 'Payment needs attention',
    description: 'Complete the payment step to activate Kilo Pass for Organizations.',
  },
};

export function toCondition(condition: ProcessingCondition): OrgKiloPassCondition | undefined {
  const kind = classifyKiloPassOrgProcessingCondition(condition);
  if (kind == null) {
    return undefined;
  }
  return { kind, ...CONDITION_COPY[kind] };
}

/**
 * Maps a current-period allocation from microdollars onto the USD amounts the
 * allocation views render.
 */
export function toCurrentAllocation(allocation: CurrentAllocationResult): OrgKiloPassAllocation {
  return {
    organizationId: allocation.organizationId,
    organizationName: allocation.organizationName,
    kind: allocation.kind,
    passCount: allocation.passCount,
    hasProratedCredits: allocation.hasProratedCredits,
    baseCreditsUsd: fromMicrodollars(allocation.baseCreditsMicrodollars),
    qualifyingSpendUsd: fromMicrodollars(allocation.qualifyingSpendMicrodollars),
    unlockTargetUsd: fromMicrodollars(allocation.unlockTargetMicrodollars),
    bonusCreditsUsd: fromMicrodollars(allocation.bonusCreditsMicrodollars),
    bonusState: allocation.bonusState,
  };
}

export function toCurrentAllocations(
  allocations: CurrentAllocationResult[]
): OrgKiloPassAllocation[] {
  return allocations.map(toCurrentAllocation);
}

/**
 * Resolves the display terms for one tier. Prefers the versioned `terms`
 * payload the summary, setup, and detail API outputs carry.
 */
export function toOrgKiloPassTerms(source: {
  tier: OrgKiloPassTier;
  terms: OrgKiloPassTerms;
}): OrgKiloPassTerms {
  return source.terms;
}

/** Resolves the selectable terms for setup from the API's `terms` array. */
export function toSetupTerms(setup: {
  paidSeatCount: number;
  terms: OrgKiloPassTerms[];
}): OrgKiloPassTerms[] {
  return setup.terms;
}

/**
 * Resolves the detail view's display terms and cadence. Reads the versioned
 * `terms` and `cadence` fields the detail API output carries.
 */
export function toDetailPresentation(detail: {
  tier: OrgKiloPassTier;
  terms: OrgKiloPassTerms;
  cadence: 'monthly' | 'yearly';
}): { terms: OrgKiloPassTerms; cadence: OrgKiloPassCadence } {
  return {
    terms: toOrgKiloPassTerms(detail),
    cadence: detail.cadence,
  };
}

export function toSetupAllocations(
  organizationId: string,
  organizationName: string,
  children: { id: string; name: string }[]
): OrgKiloPassAllocation[] {
  return [
    { organizationId, organizationName, kind: 'parent', passCount: 0 },
    ...children.map(child => ({
      organizationId: child.id,
      organizationName: child.name,
      kind: 'child' as const,
      passCount: 0,
    })),
  ];
}
