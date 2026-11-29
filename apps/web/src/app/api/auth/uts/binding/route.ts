import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBinding,
  hasBrowserBinding,
  readBrowserAuthority,
  recoverBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

export async function POST(request: Request): Promise<Response> {
  const cookieHeader = request.headers.get('cookie');
  const issuance = browserSessionSetup();
  const setup =
    issuance ??
    (hasBrowserBinding(cookieHeader)
      ? browserSessionSetup(undefined, undefined, 'existing')
      : null);
  if (setup === null) return browserSessionResponse({ status: 404 });
  if (!isAppOriginSubmission(setup, request) || request.headers.has('authorization')) {
    return browserSessionResponse({ status: 403 });
  }
  try {
    const secure = setup.appOrigin.startsWith('https://');
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return browserSessionResponse({ status: 503 });
    if (issuance === null)
      return browserSessionResponse({ status: selected.kind === 'ended' ? 204 : 409 });
    if (selected.kind === 'missing_credential') return browserSessionResponse({ status: 409 });
    if (selected.kind === 'recoverable') {
      const recovered = await recoverBrowserAuthority(selected, cookieHeader, secure);
      return recovered === undefined
        ? browserSessionResponse({ status: 503 })
        : browserSessionResponse({ status: 204, setCookies: recovered.setCookies });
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
