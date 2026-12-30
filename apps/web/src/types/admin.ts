import { KILO_PASS_ORG_AGREEMENT_STATES } from '@kilocode/app-shared/commerce';
import * as z from 'zod';
import type {
  User,
  UserAdminNote,
  Organization,
  OrganizationMembership,
  AutoTopUpConfig,
} from '@kilocode/db/schema';
import type { PaymentMethodStatus } from '@kilocode/web-shared/lib/payment-method-status';
import type { UtsRecoveryState } from '@/lib/user/uts-recovery-state';
import { OrganizationSchema } from '@kilocode/web-shared/lib/organizations/organization-types';
import { type BalanceForUser } from '@kilocode/web-shared/lib/user/balance';
import {
  PaginationMetadataSchema,
  type PaginationMetadata,
} from '@kilocode/web-shared/types/pagination';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import type { ClientUser } from '@/lib/user/client-user';

export type { PaymentMethodStatus };

export type HasPaymentStatus = {
  paymentMethodStatus: PaymentMethodStatus;
};
export type HasCreditInfo = {
  creditInfo: BalanceForUser;
};
// Shared UserDetailProps type for components that need the full user object
export type UserTableProps = ClientUser &
  HasPaymentStatus & { is_blacklisted_by_domain: boolean; admin_notes: NoteWithAdminUser[] };
export type UserOrganizationMembershipProps = {
  organization_memberships: {
    membership: OrganizationMembership;
    organization: Organization;
  }[];
};

export type HasAutoTopUpConfig = {
  autoTopUpConfig: AutoTopUpConfig | null;
};
export type HasSSOProtectedDomain = {
  is_sso_protected_domain: boolean;
};
export type HasLoginMethods = {
  login_methods: {
    provider: AuthProviderId;
    email: string;
    source: 'linked' | 'inferred';
    email_relation: 'primary' | 'different' | 'conflict';
  }[];
};
export type UserDetailProps = UserTableProps &
  HasCreditInfo &
  UserOrganizationMembershipProps &
  HasAutoTopUpConfig &
  HasSSOProtectedDomain &
  HasLoginMethods & {
    uts_recovery_state: UtsRecoveryState;
  };
export type UsersApiResponse = {
  users: UserTableProps[];
  pagination: PaginationMetadata;
};

export const AdminOrganizationSchema = OrganizationSchema.extend({
  member_count: z.number(),
  subscription_amount_usd: z.number().nullable(),
  latest_stripe_status: z.string().nullable(),
  kilo_pass_tier: z.string().nullable(),
  kilo_pass_state: z.enum(KILO_PASS_ORG_AGREEMENT_STATES).nullable(),
  kiloclaw_count: z.number(),
  has_github_integration: z.boolean(),
  has_gitlab_integration: z.boolean(),
  has_slack_integration: z.boolean(),
  has_sso_configured: z.boolean(),
  has_provider_controls: z.boolean(),
  has_data_privacy: z.boolean(),
});

export const OrganizationsApiGetResponseSchema = z.object({
  organizations: z.array(AdminOrganizationSchema),
  pagination: PaginationMetadataSchema,
});

export type NoteWithAdminUser = UserAdminNote & {
  admin_kilo_user: Pick<User, 'id' | 'google_user_name' | 'google_user_email'> | null;
};

export const AdminCreditTransactionSchema = z.object({
  id: z.string(),
  amount_microdollars: z.number(),
  expiration_baseline_microdollars_used: z.number().nullable(),
  is_free: z.boolean(),
  description: z.string().nullable(),
  stripe_payment_id: z.string().nullable(),
  credit_category: z.string().nullable(),
  expiry_date: z.string().datetime().nullable(),
  paid_credit_policy: z.string().nullable().optional(),
  credit_source: z.string().nullable().optional(),
  created_at: z.string().datetime(),
  created_by_kilo_user_id: z.string().nullable(),
  created_by_user_name: z.string().nullable(),
  created_by_user_email: z.string().nullable(),
});

export type AdminCreditTransaction = z.infer<typeof AdminCreditTransactionSchema>;

export const AdminCreditTransactionsSummarySchema = z.object({
  total_count: z.number(),
  total_microdollars: z.number(),
});

export type AdminCreditTransactionsSummary = z.infer<typeof AdminCreditTransactionsSummarySchema>;

export const AdminCreditTransactionsPageSchema = z.object({
  credit_transactions: z.array(AdminCreditTransactionSchema),
  next_cursor: z.string().nullable(),
  has_more: z.boolean(),
  summary: AdminCreditTransactionsSummarySchema.nullable(),
});

export type AdminCreditTransactionsPage = z.infer<typeof AdminCreditTransactionsPageSchema>;

export type AddCreditRequest = {
  email: string;
  // Conventional names (preferred)
  amount_usd?: number | null;
  description?: string | null;
  credit_category?: string;
  credit_expiry_date?: string;
  creditKind?: 'paid' | 'promotional';
  expiry_hours?: number | null;
  never_expire?: boolean;
  // Legacy names (for backward compatibility)
  // ref, e.g.: https://www.val.town/x/kilocode/stream-github-superstars/code/issue-credits.ts is still using old names.
  creditAmount?: number | null;
  creditDescription?: string | null;
  idempotencyKey?: string;
  creditExpiryDate?: string;
  creditExpiryHours?: number | null;
};

export const sortableFields = [
  'google_user_email',
  'created_at',
  'updated_at',
  'blocked_at',
  'microdollars_used',
  'total_microdollars_acquired',
] as const;

export type SortableField = (typeof sortableFields)[number];

export const STYTCH_FINGERPRINT_TYPES = [
  'visitor_fingerprint',
  'browser_fingerprint',
  'network_fingerprint',
  'hardware_fingerprint',
] as const;

export type StytchFingerprintType = (typeof STYTCH_FINGERPRINT_TYPES)[number];
export const ascendingFirstFields: SortableField[] = ['google_user_email'];

export const organizationSortableFields = [
  'name',
  'microdollars_used',
  'balance',
  'member_count',
  'plan',
  'kilo_pass_tier',
  'latest_stripe_status',
  'subscription_amount_usd',
] as const;

export type OrganizationSortableField = (typeof organizationSortableFields)[number];

export type CreditCategorySortableField =
  | 'credit_category'
  | 'is_user_selfservicable'
  | 'promotion_ends_at'
  | 'first_used_at'
  | 'last_used_at'
  | 'user_count'
  | 'blocked_user_count'
  | 'credit_count'
  | 'total_dollars'
  | 'user_count_last_week'
  | 'credit_count_last_week'
  | 'total_dollars_last_week';

export type CreditCategorySortConfig = {
  field: CreditCategorySortableField;
  direction: 'asc' | 'desc';
};

export type SortConfig = {
  field: SortableField;
  direction: 'asc' | 'desc';
};

export const hasValidationFilterValues = ['all', 'true', 'false'] as const;
export type HasValidationFilter = (typeof hasValidationFilterValues)[number];

export const blockedStatusFilterValues = ['all', 'blocked', 'not_blocked'] as const;
export type BlockedStatusFilter = (typeof blockedStatusFilterValues)[number];

export const orgMembershipFilterValues = ['all', 'in_org', 'not_in_org'] as const;
export type OrgMembershipFilter = (typeof orgMembershipFilterValues)[number];

export const paymentStatusFilterValues = ['all', 'paid', 'never_paid'] as const;
export type PaymentStatusFilter = (typeof paymentStatusFilterValues)[number];

export const autoTopUpFilterValues = ['all', 'enabled', 'disabled'] as const;
export type AutoTopUpFilter = (typeof autoTopUpFilterValues)[number];

function parseFilter<T extends string>(value: string | null | undefined, allowed: readonly T[]): T {
  return allowed.includes(value as T) ? (value as T) : ('all' as T);
}

export const parseHasValidationFilter = (value: string | null | undefined): HasValidationFilter =>
  parseFilter(value, hasValidationFilterValues);

export const parseBlockedStatusFilter = (value: string | null | undefined): BlockedStatusFilter =>
  parseFilter(value, blockedStatusFilterValues);

export const parseOrgMembershipFilter = (value: string | null | undefined): OrgMembershipFilter =>
  parseFilter(value, orgMembershipFilterValues);

export const parsePaymentStatusFilter = (value: string | null | undefined): PaymentStatusFilter =>
  parseFilter(value, paymentStatusFilterValues);

export const parseAutoTopUpFilter = (value: string | null | undefined): AutoTopUpFilter =>
  parseFilter(value, autoTopUpFilterValues);
