import 'server-only';
import { and, eq, isNull } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { organizations } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { withGatewayOAuthChallenge } from '@kilocode/web-shared/lib/ai-gateway/oauth-discovery';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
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
    if (organizationId !== undefined) {
      const [row] = await readDb
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
        .limit(1);
      if (!row) {
        return NextResponse.json(
          { success: false, error: 'org_mismatch' },
          { status: 403, headers: PRIVATE_NO_STORE }
        );
      }
      organization = row;
    }
    const { balance } = await getBalanceAndOrgSettings(organizationId, user, readDb);
    return NextResponse.json(
      {
        account: {
          id: user.id,
          name: user.google_user_name ?? null,
          email: user.google_user_email ?? null,
        },
        organization,
        balance: {
          credits: balance,
          isDepleted: balance <= 0,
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
