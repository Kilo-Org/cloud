import { manageOrgOidcPolicies } from '@kilocode/web-shared/lib/uts-bff/credential-management';

type Context = { params: Promise<{ id: string; policyId: string }> };

export async function DELETE(request: Request, { params }: Context) {
  const { id: orgId, policyId } = await params;
  return manageOrgOidcPolicies(request, orgId, { action: 'revoke', id: policyId });
}
