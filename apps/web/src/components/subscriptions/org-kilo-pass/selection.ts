import { z } from 'zod';
import { KILO_PASS_TIERS } from '@kilocode/app-shared/commerce';
import type { OrgKiloPassAllocation, OrgKiloPassTier } from './types';

const orgKiloPassSelectionSchema = z.object({
  tier: z.enum(KILO_PASS_TIERS),
  allocations: z.array(
    z.object({
      organizationId: z.string(),
      organizationName: z.string(),
      kind: z.enum(['parent', 'child']),
      passCount: z.number().int().nonnegative(),
    })
  ),
});

export type OrgKiloPassSelection = z.infer<typeof orgKiloPassSelectionSchema> & {
  tier: OrgKiloPassTier;
  allocations: OrgKiloPassAllocation[];
};

const storageKey = (organizationId: string) => `org-kilo-pass-selection:${organizationId}`;

export function childAllocationInput(allocations: OrgKiloPassAllocation[]) {
  const input: { childOrganizationId: string; passCount: number }[] = [];
  for (const allocation of allocations) {
    if (allocation.kind === 'child' && allocation.passCount > 0) {
      input.push({
        childOrganizationId: allocation.organizationId,
        passCount: allocation.passCount,
      });
    }
  }
  return input;
}

export function saveOrgKiloPassSelection(organizationId: string, selection: OrgKiloPassSelection) {
  try {
    sessionStorage.setItem(storageKey(organizationId), JSON.stringify(selection));
  } catch {
    // Storage can be blocked or full; the checkout still proceeds with live state.
  }
}

export function loadOrgKiloPassSelection(organizationId: string): OrgKiloPassSelection | null {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(storageKey(organizationId));
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const selection = orgKiloPassSelectionSchema.safeParse(JSON.parse(raw));
    return selection.success ? selection.data : null;
  } catch {
    return null;
  }
}

export function clearOrgKiloPassSelection(organizationId: string) {
  try {
    sessionStorage.removeItem(storageKey(organizationId));
  } catch {
    // Storage can be blocked; there is no draft left to clear.
  }
}

/**
 * Reconciles a persisted checkout draft with live setup data so stale tiers,
 * removed children, renamed organizations, and over-allocated child pass counts
 * cannot leak into a new checkout.
 */
export function reconcileOrgKiloPassSelection(
  selection: OrgKiloPassSelection,
  setup: {
    parent: { organizationId: string; organizationName: string };
    terms: { tier: OrgKiloPassTier }[];
    children: { id: string; name: string }[];
    paidSeatCount: number;
  }
): OrgKiloPassSelection {
  const offeredTiers = setup.terms.map(option => option.tier);
  const tier = offeredTiers.includes(selection.tier)
    ? selection.tier
    : offeredTiers.includes('tier_19')
      ? 'tier_19'
      : (offeredTiers[0] ?? selection.tier);

  const savedChildPassCounts = new Map(
    selection.allocations
      .filter(allocation => allocation.kind === 'child')
      .map(allocation => [allocation.organizationId, allocation.passCount])
  );
  const carriedChildPassCount = setup.children.reduce(
    (total, child) => total + (savedChildPassCounts.get(child.id) ?? 0),
    0
  );
  const resetChildren = carriedChildPassCount > setup.paidSeatCount;

  return {
    tier,
    allocations: [
      {
        organizationId: setup.parent.organizationId,
        organizationName: setup.parent.organizationName,
        kind: 'parent' as const,
        passCount: 0,
      },
      ...setup.children.map(child => ({
        organizationId: child.id,
        organizationName: child.name,
        kind: 'child' as const,
        passCount: resetChildren ? 0 : (savedChildPassCounts.get(child.id) ?? 0),
      })),
    ],
  };
}
