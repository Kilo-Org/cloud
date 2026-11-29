import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { NextResponse } from 'next/server';

export async function GET(): Promise<
  NextResponse<{ error: string } | { balance: number; isDepleted: boolean }>
> {
  const { user, authFailedResponse, organizationId } = await getUserFromAuth({
    adminOnly: false,
    uts: { scope: KILO_API_UTS_SCOPES.profileRead },
  });

  if (authFailedResponse) return authFailedResponse;

  const { balance } = await getBalanceAndOrgSettings(organizationId, user);

  return NextResponse.json({ balance, isDepleted: balance <= 0 });
}
