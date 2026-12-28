import { manageDeviceGrants } from '@kilocode/web-shared/lib/uts-bff/credential-management';

export function GET(request: Request) {
  return manageDeviceGrants(request, { action: 'list' });
}
