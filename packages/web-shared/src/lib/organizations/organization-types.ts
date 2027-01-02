import * as z from 'zod';
import {
  type OrganizationMembershipListEntry,
  type OrganizationMembershipRef,
  MODE_NAME_MAX_LENGTH,
  MODE_SLUG_MAX_LENGTH,
  MODE_SLUG_PATTERN,
  ORGANIZATION_NAME_MAX_LENGTH,
  ORGANIZATION_ROLES,
} from '@kilocode/app-shared/organizations';
import type { Organization, organization_invitations } from '@kilocode/db/schema';
import type { RunningTrialStage } from '@kilocode/organization-entitlement';
import { hasVisibleText } from '@kilocode/app-shared/text';
import type { Result } from '@kilocode/web-shared/lib/maybe-result';
import { CompanyDomainSchema } from './company-domain';

// Re-export base types that don't depend on schema.ts
export type {
  OrganizationRole,
  OrganizationPlan,
  OrganizationSettings,
  OrganizationAutoModelSettings,
  OrganizationModeConfig,
  EditGroupConfig,
} from './organization-base-types';
export {
  OrganizationPlanSchema,
  OrganizationModeConfigSchema,
  OrganizationSettingsSchema,
  OrganizationAutoModelSettingsSchema,
} from './organization-base-types';

import type { OrganizationRole, OrganizationPlan } from './organization-base-types';
import { OrganizationPlanSchema, OrganizationSettingsSchema } from './organization-base-types';

export const OrganizationRoleSchema = z.enum(ORGANIZATION_ROLES);

export const OrganizationModeNameSchema = z
  .string()
  .min(1, 'Mode name is required')
  .max(MODE_NAME_MAX_LENGTH, `Mode name must be ${MODE_NAME_MAX_LENGTH} characters or fewer`);

export const OrganizationModeSlugSchema = z
  .string()
  .min(1, 'Mode slug is required')
  .max(MODE_SLUG_MAX_LENGTH, `Mode slug must be ${MODE_SLUG_MAX_LENGTH} characters or fewer`)
  .regex(MODE_SLUG_PATTERN, 'Mode slug must contain only lowercase letters, numbers, and hyphens');

// The DB stores 'yearly' instead of 'annual'; Stripe uses 'year'/'month'.
export const BillingCycleSchema = z.enum(['monthly', 'annual']);
export type BillingCycle = z.infer<typeof BillingCycleSchema>;

export function billingCycleToDb(cycle: BillingCycle): 'monthly' | 'yearly' {
  return cycle === 'annual' ? 'yearly' : 'monthly';
}

export function toBillingCycle(source: 'monthly' | 'yearly' | 'month' | 'year'): BillingCycle {
  return source === 'yearly' || source === 'year' ? 'annual' : 'monthly';
}

/** @deprecated Use toBillingCycle */
export const billingCycleFromDb: (dbCycle: 'monthly' | 'yearly') => BillingCycle = toBillingCycle;
/** @deprecated Use toBillingCycle */
export const billingCycleFromStripeInterval: (interval: 'month' | 'year') => BillingCycle =
  toBillingCycle;

// `trim()` keeps zero-width and control characters, which made a blank name pass the length check.
export const OrganizationNameSchema = z
  .string()
  .trim()
  .refine(hasVisibleText, 'Organization name is required')
  .max(
    ORGANIZATION_NAME_MAX_LENGTH,
    `Organization name must be ${ORGANIZATION_NAME_MAX_LENGTH} characters or fewer`
  );

export const OrganizationCreateRequestSchema = z.object({
  name: OrganizationNameSchema,
  autoAddCreator: z.boolean().optional().default(false),
  company_domain: CompanyDomainSchema.optional(),
});

export const OrganizationSchema = z.object({
  id: z.string(),
  name: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  microdollars_used: z.number(),
  total_microdollars_acquired: z.number(),
  next_credit_expiration_at: z.string().nullable(),
  stripe_customer_id: z.string().nullable(),
  auto_top_up_enabled: z.boolean(),
  settings: OrganizationSettingsSchema,
  seat_count: z.number().min(0).default(0),
  require_seats: z.boolean().default(true),
  created_by_kilo_user_id: z.string().nullable(),
  deleted_at: z.string().nullable(),
  sso_domains: z.array(z.string()),
  parent_organization_id: z.string().nullable(),
  plan: OrganizationPlanSchema,
  free_trial_end_at: z.string().nullable(),
  company_domain: z.string().nullable(),
});

export type UserOrganizationWithSeats = {
  organizationName: string;
  organizationId: Organization['id'];
  /**
   * The parent organization's id for a child org, `null` for a top-level one.
   * `organizations.list` carries it so a screen can tell the two apart on its
   * first frame, before the heavier membership payload arrives.
   */
  parentOrganizationId: Organization['parent_organization_id'];
  role: OrganizationRole;
  memberCount: number;
  balance: number;
  requireSeats: boolean;
  plan: OrganizationPlan;
  created_at: Organization['created_at'];
  isSalesDemo?: boolean;
  /**
   * The organization subscription gate's own verdict
   * (`classifyOrganizationEntitlement`): the trial passed its enforcement
   * window and no seat subscription, sponsorship, or suppression replaced it.
   * Clients read it instead of re-deriving the plan state from seats and
   * balance, so the surfaced refusal always matches `requireActiveSubscriptionOrTrial`.
   */
  isTrialExpiredForEnforcement: boolean;
  /**
   * The stage of a trial that is still running, from the same
   * `classifyOrganizationEntitlement` verdict as the gate above: one of the
   * `RunningTrialStage` set (`trial_active`, `trial_ending_soon`,
   * `trial_ending_very_soon`, or `trial_expires_today`). It is `null` whenever
   * the trial is not the organization's operative state — a paying seat
   * subscription, a sponsorship, suppressed trial messaging, or a disabled
   * seat requirement replaced it, or the trial has already expired — so a
   * client can render "on trial" from this field alone instead of re-deriving
   * it on the device. The declared type is the set the server actually
   * publishes: the expired stages and `subscribed` never appear here, so a
   * consumer cannot render a stage the wire never sends.
   */
  trialStatus: RunningTrialStage | null;
  /**
   * The ISO instant the running trial ends, carrying
   * `getOrganizationTrialEndDate`'s answer (`free_trial_end_at`, or creation
   * plus the trial duration when the organization never set one). It is `null`
   * exactly when `trialStatus` is, so the date is only ever published for a
   * trial that is still running. Informational only: `isTrialExpiredForEnforcement`
   * remains the verdict a client gates on.
   */
  trialEndsAt: string | null;
  seatCount: {
    used: number;
    total: number;
  };
};

export type InheritedChildOrganization = Pick<
  UserOrganizationWithSeats,
  'organizationId' | 'organizationName' | 'role'
>;

export type UserOrganizationWithInheritedChildren = UserOrganizationWithSeats & {
  inheritedChildren: InheritedChildOrganization[];
};

/** Lean organization row consumed by the authenticated app shell. */
export type SidebarOrganization = Pick<
  UserOrganizationWithSeats,
  'organizationId' | 'organizationName' | 'role'
> & {
  inheritedChildren: InheritedChildOrganization[];
};

// Assert the server contract types stay assignable to the shared membership
// schemas. `AssertTrue` is what makes drift a build error: a bare conditional
// type may legally resolve to `false`, and `never` would even satisfy
// `extends true`, so neither fails typecheck alone.
type AssertTrue<T extends true> = T;

type _AssertInheritedChildMatchesMembershipRef = AssertTrue<
  InheritedChildOrganization extends OrganizationMembershipRef ? true : false
>;
type _AssertUserOrganizationMatchesMembershipListEntry = AssertTrue<
  UserOrganizationWithInheritedChildren extends OrganizationMembershipListEntry ? true : false
>;
type _AssertSidebarOrganizationMatchesMembershipListEntry = AssertTrue<
  SidebarOrganization extends OrganizationMembershipListEntry ? true : false
>;

export const InvitedOrganizationMemberSchema = z.object({
  email: z.string(),
  role: OrganizationRoleSchema,
  inviteDate: z.string().nullable(),
  /**
   * The raw accept-invite token and its URL. Only rows written before the
   * digest cutover still hold the token; a new invitation shows its URL once,
   * when it is created.
   */
  inviteToken: z.string().optional(),
  inviteId: z.string(),
  status: z.literal('invited'),
  inviteUrl: z.string().optional(),
  emailStatus: z.enum(['pending', 'sending', 'delivered', 'failed']).nullable(),
  dailyUsageLimitUsd: z.number().nullable(),
  currentDailyUsageUsd: z.number().nullable(),
});

type InvitedMember = z.infer<typeof InvitedOrganizationMemberSchema>;

export const ChildOrganizationSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
});

export const ChildOrganizationMembershipSchema = ChildOrganizationSummarySchema.extend({
  role: OrganizationRoleSchema,
});

export const ActiveOrganizationMemberSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  role: OrganizationRoleSchema,
  status: z.literal('active'),
  inviteDate: z.string().nullable(),
  imageUrl: z.string().nullable().optional(),
  dailyUsageLimitUsd: z.number().nullable(),
  currentDailyUsageUsd: z.number().nullable(),
  childOrganizationMemberships: z.array(ChildOrganizationMembershipSchema).optional(),
});

type ActiveMember = z.infer<typeof ActiveOrganizationMemberSchema>;

export type OrganizationMember = InvitedMember | ActiveMember;

export const OrganizationMemberSchema = z.discriminatedUnion('status', [
  ActiveOrganizationMemberSchema,
  InvitedOrganizationMemberSchema,
]);

export const PublicInvitedOrganizationMemberSchema = InvitedOrganizationMemberSchema.omit({
  inviteToken: true,
  inviteId: true,
  inviteUrl: true,
  dailyUsageLimitUsd: true,
  currentDailyUsageUsd: true,
});

export const PublicActiveOrganizationMemberSchema = ActiveOrganizationMemberSchema.omit({
  dailyUsageLimitUsd: true,
  currentDailyUsageUsd: true,
  childOrganizationMemberships: true,
});

export const PublicOrganizationMemberSchema = z.discriminatedUnion('status', [
  PublicActiveOrganizationMemberSchema,
  PublicInvitedOrganizationMemberSchema,
]);

export const PublicOrganizationMembersSchema = z.array(PublicOrganizationMemberSchema);

export type PublicOrganizationMember = z.infer<typeof PublicOrganizationMemberSchema>;

// Member-visible variants returned by `organizations.withMembers` for `member`
// callers. The member response omits the Stripe customer id, the invite
// secret, and per-member daily usage, so the type reflects the stripped shape
// instead of casting back to the admin superset.
export const MemberOrganizationSchema = OrganizationSchema.omit({
  stripe_customer_id: true,
});

export const MemberInvitedOrganizationMemberSchema = InvitedOrganizationMemberSchema.omit({
  inviteToken: true,
  inviteUrl: true,
  currentDailyUsageUsd: true,
});

export const MemberActiveOrganizationMemberSchema = ActiveOrganizationMemberSchema.omit({
  currentDailyUsageUsd: true,
});

export const MemberOrganizationMemberSchema = z.discriminatedUnion('status', [
  MemberActiveOrganizationMemberSchema,
  MemberInvitedOrganizationMemberSchema,
]);

export const OrganizationRowWithMembersSchema = OrganizationSchema.extend({
  members: z.array(OrganizationMemberSchema),
});

export type ChildOrganizationSummary = z.infer<typeof ChildOrganizationSummarySchema>;
export type ChildOrganizationMembership = z.infer<typeof ChildOrganizationMembershipSchema>;

export type OrganizationSsoPolicyView = {
  required: boolean;
  source: 'self' | 'direct_parent' | null;
  domains: string[];
  configurationError: boolean;
};

/** SSO status an organization member may read: the card's states and its domain label. */
export type OrganizationSsoStatusView = {
  isDomainVerified: boolean;
  hasConnection: boolean;
  /**
   * Name of the verified WorkOS domain when the organization holds one, otherwise the
   * name of the first configured domain. `null` when no domain is configured.
   */
  domain: string | null;
};

/**
 * SSO configuration read by a caller who may manage it: the status above plus the
 * provider organization and each domain with its verification state. Domain
 * `state` stays a plain string so a client component can compare it without
 * pulling the provider SDK into the browser bundle.
 */
export type OrganizationSsoConfigView =
  | ({ kind: 'status' } & OrganizationSsoStatusView)
  | ({
      kind: 'configuration';
      workosOrganization: {
        id: string;
        name: string;
        domains: { domain: string; state: string }[];
      };
    } & OrganizationSsoStatusView);

export type OrganizationWithMembers = z.infer<typeof OrganizationSchema> & {
  callerRole: Exclude<OrganizationRole, 'member'>;
  members: OrganizationMember[];
  childOrganizations: ChildOrganizationSummary[];
  effectiveSsoPolicy: OrganizationSsoPolicyView;
};

export type MemberOrganizationMember = z.infer<typeof MemberOrganizationMemberSchema>;

export type MemberOrganizationWithMembers = z.infer<typeof MemberOrganizationSchema> & {
  callerRole: 'member';
  members: MemberOrganizationMember[];
  childOrganizations: ChildOrganizationSummary[];
  effectiveSsoPolicy: OrganizationSsoPolicyView;
};

export type OrganizationWithMembersResponse =
  | OrganizationWithMembers
  | MemberOrganizationWithMembers;

/** A member row from `withMembers`, in either the admin or member variant. */
export type OrganizationMemberResponse = OrganizationMember | MemberOrganizationMember;

export type AcceptInviteResult = Result<
  {
    invitation: typeof organization_invitations.$inferSelect;
    organizationId: string;
    role: OrganizationRole;
    /** True when this call inserted the membership, false when it already existed. */
    membershipInserted: boolean;
  },
  string
>;

export const UsageStatsSchema = z.object({
  totalCost: z.number(),
  totalRequestCount: z.number(),
  totalInputTokens: z.number(),
  totalOutputTokens: z.number(),
});

export type UsageDetailByDay = Array<{
  date: string;
  user: {
    name: string;
    email: string;
  };
  model?: string;
  microdollarCost: string | null;
  tokenCount: number;
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
}>;

export type UsageDetails = {
  daily: UsageDetailByDay;
};

export const TimePeriodSchema = z.enum(['week', 'month', 'year', 'all']);
export type TimePeriod = z.infer<typeof TimePeriodSchema>;
