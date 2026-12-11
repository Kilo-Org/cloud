import 'server-only';
import { and, eq, isNull } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { organizations } from '@kilocode/db/schema';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { withGatewayOAuthChallenge } from '@kilocode/web-shared/lib/ai-gateway/oauth-discovery';
import {
  accountBalanceMicrodollars,
  findOrganizationMemberBalanceRow,
  organizationMemberBalance,
} from '@kilocode/worker-utils/account-access';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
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
      // Run organization lookup, membership check, and balance read in one repeatable-read
      // read-only transaction so a removed direct member cannot fall through to the full org
      // balance, and no credit-expiration ledger writes happen on a read-only scope.
      const orgBalance = await readDb.transaction(
        async tx => {
          const [orgRow] = await tx
            .select({
              id: organizations.id,
              name: organizations.name,
              total_microdollars_acquired: organizations.total_microdollars_acquired,
              microdollars_used: organizations.microdollars_used,
            })
            .from(organizations)
            .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
            .limit(1);
          if (!orgRow) return null;
          const memberRow = await findOrganizationMemberBalanceRow(
            tx,
            organizationId,
            user.id,
            'daily'
          );
          if (memberRow !== null) {
            return {
              organization: { id: orgRow.id, name: orgRow.name },
              balanceMicrodollars: organizationMemberBalance(memberRow).balanceMicrodollars,
            };
          }
          // Only positively confirmed inherited parent members or billing_managers read the full
          // organization ledger balance; an absent membership returns null -> 403 org_mismatch.
          if (
            !(await hasEffectiveOrganizationAccess(tx, { kiloUserId: user.id, organizationId }))
          ) {
            return null;
          }
          return {
            organization: { id: orgRow.id, name: orgRow.name },
            balanceMicrodollars: accountBalanceMicrodollars(orgRow),
          };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' }
      );
      if (orgBalance === null) {
        return NextResponse.json(
          { success: false, error: 'org_mismatch' },
          { status: 403, headers: PRIVATE_NO_STORE }
        );
      }
      organization = orgBalance.organization;
      balanceMicrodollars = orgBalance.balanceMicrodollars;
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
