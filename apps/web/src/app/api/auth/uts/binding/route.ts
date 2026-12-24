import {
  browserSessionResponse,
  browserSessionSetup,
  existingBrowserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isSecureBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  createBrowserBinding,
  hasBrowserBinding,
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { isUtsBrowserStartRateLimited } from '@/lib/auth/uts-browser-start-rate-limit';

export async function POST(request: Request): Promise<Response> {
  const cookieHeader = request.headers.get('cookie');
  const issuance = browserSessionSetup();
  const setup =
    issuance ?? (hasBrowserBinding(cookieHeader) ? existingBrowserSessionSetup() : null);
  if (setup === null) return browserSessionResponse({ status: 404 });
  if (!isAppOriginSubmission(setup, request) || request.headers.has('authorization')) {
    return browserSessionResponse({ status: 403 });
  }
  let setCookies: readonly string[] = [];
  try {
    const secure = isSecureBrowserAuthority(setup);
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return browserSessionResponse({ status: 503 });
    setCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
    if (issuance === null)
      return browserSessionResponse({ status: selected.kind === 'ended' ? 204 : 409, setCookies });
    if (selected.kind === 'missing_credential')
      return browserSessionResponse({ status: 409, setCookies });
    if (selected.kind === 'recoverable') {
      const recovered = await recoverBrowserAuthority(selected, cookieHeader, secure);
      return recovered === undefined
        ? browserSessionResponse({ status: 503, setCookies })
        : browserSessionResponse({ status: 204, setCookies: recovered.setCookies });
    }
    if (selected.kind !== 'unbound' && selected.kind !== 'stale')
      return browserSessionResponse({ status: 204, setCookies });
    if (await isUtsBrowserStartRateLimited(request)) {
      return browserSessionResponse({ status: 429, setCookies });
    }
    return browserSessionResponse({
      status: 204,
      setCookies: [...setCookies, await createBrowserBinding(secure)],
    });
  } catch {
    return browserSessionResponse({ status: 503, setCookies });
  }
}
