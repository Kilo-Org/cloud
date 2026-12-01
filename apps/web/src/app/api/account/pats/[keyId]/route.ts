import { manageAccountCredential } from '@kilocode/web-shared/lib/uts-bff/credential-management';

export async function DELETE(request: Request, { params }: { params: Promise<{ keyId: string }> }) {
  const { keyId } = await params;
  return manageAccountCredential(request, { kind: 'pat' }, { action: 'revoke', id: keyId });
}
