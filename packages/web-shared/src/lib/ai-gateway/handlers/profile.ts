import 'server-only';
import { and, eq, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { NextResponse } from 'next/server';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organization_user_limits,
  organization_user_usage,
  organizations,
} from '@kilocode/db/schema';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { withGatewayOAuthChallenge } from '@kilocode/web-shared/lib/ai-gateway/oauth-discovery';
import {
  accountBalanceMicrodollars,
  isOrganizationMemberBalanceEligible,
  organizationMemberBalance,
  organizationMemberLimitJoinCondition,
  organizationMemberUsageJoinCondition,
} from '@kilocode/worker-utils/account-access';
import {
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationMembershipsTable,
  parentOrganizationsTable,
  resolveEffectiveOrganizationRole,
} from '@kilocode/worker-utils/organization-membership';
import { resolveGatewayProfileAccount } from './gateway-bearer';

export type GatewayProfileResponse = {
  account: {
    id: string;
    name: string | null;
    email: string | null;
  };
  organization: {
    id: string;
    name: string;
  } | null;
  balance: {
    credits: number;
    isDepleted: boolean;
  };
};

const PRIVATE_NO_STORE = { 'Cache-Control': 'private, no-store' };

const dailyMemberLimit = alias(organization_user_limits, 'daily_member_limit');
const dailyMemberUsage = alias(organization_user_usage, 'daily_member_usage');
const monthlyMemberLimit = alias(organization_user_limits, 'monthly_member_limit');
const monthlyMemberUsage = alias(organization_user_usage, 'monthly_member_usage');

/**
 * `GET /api/v1/profile`: read-only account, consented organization, and credit balance for
 * callers holding a UTS `kilo-gateway:profile.read` token. Returns only the active bound
 * organization (never enumerates other memberships).
 */
export async function handleGatewayProfileRequest(
  request: Request
): Promise<NextResponse<{ success: false; error: string } | GatewayProfileResponse>> {
  const auth = await resolveGatewayProfileAccount(request.headers);
  if (auth.authFailedResponse !== null) {
    return withGatewayOAuthChallenge(request, auth.authFailedResponse);
  }
  const { user, organizationId } = auth;
  try {
    let organization: { id: string; name: string } | null = null;
    let balanceMicrodollars: number;
    if (organizationId !== undefined) {
      // One read-only SELECT keeps the organization lookup, membership authorization, and
      // balance calculation on a single PostgreSQL MVCC snapshot, so a removed direct member
      // cannot fall through to the full organization balance and no credit-expiration writes
      // happen on this read-only scope.
      const [row] = await readDb
        .select({
          id: organizations.id,
          name: organizations.name,
          total_microdollars_acquired: organizations.total_microdollars_acquired,
          microdollars_used: organizations.microdollars_used,
          require_seats: organizations.require_seats,
          directRole: organization_memberships.role,
          inheritedRole: parentOrganizationMembershipsTable.role,
          isBot: kilocode_users.is_bot,
          serviceAccountId: organization_service_accounts.id,
          serviceAccountStatus: organization_service_accounts.status,
          serviceAccountDeletedAt: organization_service_accounts.deleted_at,
          microdollar_limit: dailyMemberLimit.microdollar_limit,
          microdollar_usage: dailyMemberUsage.microdollar_usage,
          monthly_microdollar_limit: monthlyMemberLimit.microdollar_limit,
          monthly_microdollar_usage: monthlyMemberUsage.microdollar_usage,
        })
        .from(organizations)
        .leftJoin(
          organization_memberships,
          organizationMembershipJoinCondition({
            kiloUserId: user.id,
            organizationIdColumn: organizations.id,
          })
        )
        .leftJoin(kilocode_users, eq(kilocode_users.id, user.id))
        .leftJoin(
          organization_service_accounts,
          and(
            eq(organization_service_accounts.kilo_user_id, user.id),
            eq(organization_service_accounts.organization_id, organizations.id)
          )
        )
        .leftJoin(
          dailyMemberLimit,
          organizationMemberLimitJoinCondition({
            limit: dailyMemberLimit,
            organizationIdColumn: organizations.id,
            kiloUserId: user.id,
            limitType: 'daily',
          })
        )
        .leftJoin(
          dailyMemberUsage,
          organizationMemberUsageJoinCondition({
            usage: dailyMemberUsage,
            organizationIdColumn: organizations.id,
            kiloUserId: user.id,
            limitType: 'daily',
          })
        )
        .leftJoin(
          monthlyMemberLimit,
          organizationMemberLimitJoinCondition({
            limit: monthlyMemberLimit,
            organizationIdColumn: organizations.id,
            kiloUserId: user.id,
            limitType: 'monthly',
          })
        )
        .leftJoin(
          monthlyMemberUsage,
          organizationMemberUsageJoinCondition({
            usage: monthlyMemberUsage,
            organizationIdColumn: organizations.id,
            kiloUserId: user.id,
            limitType: 'monthly',
          })
        )
        .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
        .leftJoin(
          parentOrganizationMembershipsTable,
          parentOrganizationMembershipJoinCondition(user.id)
        )
        .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
        .limit(1);
      if (row === undefined) {
        return NextResponse.json(
          { success: false, error: 'org_mismatch' },
          { status: 403, headers: PRIVATE_NO_STORE }
        );
      }
      // An active direct non-billing_manager member (or active service account) spends within
      // their member allowance; billing_manager and inherited parent members read the full
      // organization ledger balance.
      const hasDirectMemberBalance = isOrganizationMemberBalanceEligible({
        directRole: row.directRole,
        serviceAccountId: row.serviceAccountId,
        serviceAccountStatus: row.serviceAccountStatus,
        serviceAccountDeletedAt: row.serviceAccountDeletedAt,
      });
      if (hasDirectMemberBalance) {
        balanceMicrodollars = organizationMemberBalance({
          total_microdollars_acquired: row.total_microdollars_acquired,
          microdollars_used: row.microdollars_used,
          require_seats: row.require_seats,
          microdollar_limit: row.microdollar_limit,
          microdollar_usage: row.microdollar_usage,
          monthly_microdollar_limit: row.monthly_microdollar_limit,
          monthly_microdollar_usage: row.monthly_microdollar_usage,
          is_bot: row.isBot ?? false,
        }).balanceMicrodollars;
      } else if (resolveEffectiveOrganizationRole(row.directRole, row.inheritedRole) === null) {
        // An absent effective membership returns 403 rather than disclosing the org balance.
        return NextResponse.json(
          { success: false, error: 'org_mismatch' },
          { status: 403, headers: PRIVATE_NO_STORE }
        );
      } else {
        balanceMicrodollars = accountBalanceMicrodollars(row);
      }
      organization = { id: row.id, name: row.name };
    } else {
      balanceMicrodollars = accountBalanceMicrodollars(user);
    }
    const credits = fromMicrodollars(balanceMicrodollars);
    return NextResponse.json(
      {
        account: {
          id: user.id,
          name: user.google_user_name ?? null,
          email: user.google_user_email ?? null,
        },
        organization,
        balance: {
          credits,
          isDepleted: credits <= 0,
        },
      },
      { headers: PRIVATE_NO_STORE }
    );
  } catch {
    return NextResponse.json(
      { success: false, error: 'temporarily_unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' } }
    );
  }
}
