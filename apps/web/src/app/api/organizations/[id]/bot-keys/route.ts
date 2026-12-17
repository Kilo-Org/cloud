import { manageAccountCredential } from '@kilocode/web-shared/lib/uts-bff/credential-management';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  const { id: orgId } = await params;
  return manageAccountCredential(request, { kind: 'bot', orgId }, { action: 'list' });
}

export async function POST(request: Request, { params }: Context) {
  const { id: orgId } = await params;
  return manageAccountCredential(request, { kind: 'bot', orgId }, { action: 'create' });
}
