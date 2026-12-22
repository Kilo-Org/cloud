import type { NextRequest } from 'next/server';
import { handleOrganizationReadRequest } from '@/lib/organizations/organization-read-route-handler';
import { toClientOrganizationSettings } from '@/lib/organizations/client-organization';
import { CODE_INDEXING_ENABLED } from '@kilocode/web-shared/lib/config.server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const organizationId = (await params).id;

  return handleOrganizationReadRequest(
    request,
    async caller => {
      const org = await caller.organizations.withMembers({ organizationId });
      const res = {
        id: org.id,
        name: org.name,
        settings: toClientOrganizationSettings(org.plan, org.settings || {}),
      };
      // set this to false if its undefined, fixes extension coalescing undefined to true
      res.settings.code_indexing_enabled = CODE_INDEXING_ENABLED
        ? (res.settings.code_indexing_enabled ?? false)
        : false;
      return res;
    },
    // The organization in the path is the one an org-bound token must name.
    { scope: KILO_API_UTS_SCOPES.organizationsRead, organizationId }
  );
}
