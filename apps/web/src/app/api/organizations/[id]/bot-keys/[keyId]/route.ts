import { manageAccountCredential } from '@kilocode/web-shared/lib/uts-bff/credential-management';

type Context = { params: Promise<{ id: string; keyId: string }> };

export async function DELETE(request: Request, { params }: Context) {
  const { id: orgId, keyId } = await params;
  return manageAccountCredential(request, { kind: 'bot', orgId }, { action: 'revoke', id: keyId });
}

export async function POST(request: Request, { params }: Context) {
  const { id: orgId, keyId } = await params;
  return manageAccountCredential(request, { kind: 'bot', orgId }, { action: 'keep', id: keyId });
}
