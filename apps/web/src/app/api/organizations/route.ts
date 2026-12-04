import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getProfileOrganizations } from '@kilocode/web-shared/lib/organizations/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

export async function GET(
  _request: NextRequest
): Promise<NextResponse<{ error: string } | { organizations: { id: string; name: string }[] }>> {
  const { user, authFailedResponse } = await getUserFromAuth({
    adminOnly: false,
    uts: { scope: KILO_API_UTS_SCOPES.organizationsRead },
  });

  if (authFailedResponse) {
    return authFailedResponse;
  }

  const organizations = await getProfileOrganizations(user.id);

  return NextResponse.json({
    organizations: organizations.map(organization => ({
      id: organization.id,
      name: organization.name,
    })),
  });
}
