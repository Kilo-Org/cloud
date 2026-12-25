import { NextResponse } from 'next/server';
import { getAuthorizedOrgContextOrSupport } from '@/lib/organizations/organization-auth';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import type { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import {
  resolveOrganizationDefaults,
  type OrganizationDefaults,
} from '@/lib/organizations/organization-defaults';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse<OrganizationDefaults | { error: string }>> {
  const organizationId = (await params).id;
  const { success, data, nextResponse } = await getAuthorizedOrgContextOrSupport(
    organizationId,
    '/api/organizations/[id]/defaults',
    undefined,
    { requestMethod: request.method, uts: KILO_API_UTS_SCOPES.organizationsRead }
  );
  if (!success) {
    return nextResponse;
  }

  const { organization, user } = data;
  // A UTS caller's organization is the row the gate authorized; the path may spell the same UUID
  // in another case, and the policy context refuses an organization that disagrees with its id
  // argument. Legacy callers keep the raw path value exactly as before.
  const policyOrganizationId = data.userBearerFamily === 'uts' ? organization.id : organizationId;

  try {
    const defaults = await resolveOrganizationDefaults({
      organization,
      organizationId: policyOrganizationId,
      kiloUserId: user.id,
    });
    return NextResponse.json(defaults);
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'CONFLICT') {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  }
}
