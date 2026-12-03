import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBinding,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { guidedMigrationEnvironment } from '@/lib/auth/guided-migration-config';

export async function POST(request: Request) {
  const setup = guidedMigrationEnvironment() === null ? null : browserSessionSetup();
  if (!setup) return browserSessionResponse({ status: 404 });
  if (request.headers.has('authorization') || !isAppOriginSubmission(setup, request)) {
    return browserSessionResponse({ status: 403 });
  }
  const secure = setup.appOrigin.startsWith('https:');
  const selected = await readBrowserAuthority(request.headers.get('cookie'), secure);
  switch (selected.kind) {
    case 'unavailable':
      return browserSessionResponse({ status: 503 });
    case 'missing_credential':
    case 'recoverable':
      return browserSessionResponse({ status: 409 });
    case 'unbound':
      return browserSessionResponse({
        status: 204,
        setCookies: [await createBrowserBinding(secure)],
      });
    default:
      return browserSessionResponse({ status: 204 });
  }
}
