import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { ClaudeBillingOwner } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import { claudeBillingOutcomeParam } from '@/lib/claude-billing/constants';
import { claudeBillingSsoContext } from '@/lib/claude-billing/sso';

export function claudeBillingOutcomeRedirect(
  returnPath: string,
  owner: Pick<ClaudeBillingOwner, 'kind'>,
  outcome: string
): NextResponse {
  const url = new URL(returnPath, APP_URL);
  url.searchParams.set(claudeBillingOutcomeParam(owner), outcome);
  return NextResponse.redirect(url);
}
export function rejectClaudeBillingAuthorizationHeader(request: NextRequest): NextResponse | null {
  if (!request.headers.has('authorization')) return null;
  return NextResponse.json(
    { error: 'Authorization header is not allowed' },
    { status: 403, headers: { 'Cache-Control': 'no-store' } }
  );
}
export async function checkClaudeBillingOrganizationSso(
  returnPath: string,
  owner: ClaudeBillingOwner,
  auth: Parameters<typeof claudeBillingSsoContext>[0]
): Promise<NextResponse | null> {
  if (owner.kind !== 'organization') return null;
  try {
    await assertOrganizationSso(claudeBillingSsoContext(auth), owner.organizationId);
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return claudeBillingOutcomeRedirect(
      returnPath,
      owner,
      error.code === 'SERVICE_UNAVAILABLE' ? 'failed' : 'forbidden'
    );
  }
  return null;
}
