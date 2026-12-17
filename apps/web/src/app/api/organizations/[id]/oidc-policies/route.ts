import { manageOrgOidcPolicies } from '@kilocode/web-shared/lib/uts-bff/credential-management';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  const { id: orgId } = await params;
  return manageOrgOidcPolicies(request, orgId, { action: 'list' });
}

export async function POST(request: Request, { params }: Context) {
  const { id: orgId } = await params;
  return manageOrgOidcPolicies(request, orgId, { action: 'create' });
}
