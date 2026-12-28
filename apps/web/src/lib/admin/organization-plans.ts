// Metadata for organization plans surfaced in the admin UI. Derived from the
// canonical OrganizationPlanSchema so the plan filter, plan dialog, and admin
// list router input cannot drift independently.
import {
  OrganizationPlanSchema,
  type OrganizationPlan,
} from '@kilocode/web-shared/lib/organizations/organization-types';

const ORGANIZATION_PLAN_METADATA = {
  enterprise: { label: 'Enterprise' },
  teams: { label: 'Teams' },
} as const satisfies Record<OrganizationPlan, { label: string }>;

export const ORGANIZATION_PLANS = OrganizationPlanSchema.options.map(value => ({
  value,
  ...ORGANIZATION_PLAN_METADATA[value],
})) as readonly {
  readonly value: OrganizationPlan;
  readonly label: string;
}[];

export const ORGANIZATION_PLAN_VALUES = OrganizationPlanSchema.options;

const organizationPlanByValue = new Map<string, (typeof ORGANIZATION_PLANS)[number]>(
  ORGANIZATION_PLANS.map(plan => [plan.value, plan])
);

export function getOrganizationPlanLabel(value: string): string {
  return (
    organizationPlanByValue.get(value)?.label ??
    (value ? value.charAt(0).toUpperCase() + value.slice(1) : value)
  );
}
