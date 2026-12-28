import { manageDeviceGrants } from '@kilocode/web-shared/lib/uts-bff/credential-management';

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ grantId: string }> }
) {
  const { grantId } = await params;
  return manageDeviceGrants(request, { action: 'revoke', id: grantId });
}
