import { manageAccountCredential } from '@kilocode/web-shared/lib/uts-bff/credential-management';

export function GET(request: Request) {
  return manageAccountCredential(request, { kind: 'pat' }, { action: 'list' });
}

export function POST(request: Request) {
  return manageAccountCredential(request, { kind: 'pat' }, { action: 'create' });
}
