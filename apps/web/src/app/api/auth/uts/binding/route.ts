import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBinding,
  readBrowserAuthority,
  recoverBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

export async function POST(request: Request): Promise<Response> {
  const setup = browserSessionSetup();
  if (setup === null) return browserSessionResponse({ status: 404 });
  if (!isAppOriginSubmission(setup, request) || request.headers.has('authorization')) {
    return browserSessionResponse({ status: 403 });
  }
  try {
    const secure = setup.appOrigin.startsWith('https://');
    const selected = await readBrowserAuthority(request.headers.get('cookie'), secure);
    if (selected.kind === 'unavailable') return browserSessionResponse({ status: 503 });
    if (selected.kind === 'missing_credential') return browserSessionResponse({ status: 409 });
    if (selected.kind === 'recoverable') {
      const recovered = await recoverBrowserAuthority(selected);
      return browserSessionResponse({ status: recovered === undefined ? 503 : 204 });
    }
    if (selected.kind !== 'unbound') return browserSessionResponse({ status: 204 });
    return browserSessionResponse({
      status: 204,
      setCookies: [await createBrowserBinding(secure)],
    });
  } catch {
    return browserSessionResponse({ status: 503 });
  }
}
