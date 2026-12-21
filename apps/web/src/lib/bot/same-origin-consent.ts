import { APP_URL } from '@kilocode/web-shared/lib/constants';

function addressedOrigin(request: Request): string | null {
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  if (!host) {
    return new URL(APP_URL).origin;
  }
  try {
    const proto =
      request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() ||
      new URL(request.url).protocol.replace(/:$/, '');
    if (proto !== 'http' && proto !== 'https') {
      return null;
    }
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return null;
  }
}

/**
 * Require a same-origin POST from a bot consent page.
 *
 * Bot consent GET pages send `Referrer-Policy: no-referrer` so signed link
 * tokens and states never leak in `Referer` headers. Under the Fetch
 * specification, `no-referrer` makes browsers send `Origin: null` on the
 * page's own same-origin form POST.
 *
 * - A non-`"null"` `Origin` must match the addressed origin (falling back to
 *   `APP_URL` when no host header is present) and agree with `Sec-Fetch-Site`
 *   when Fetch Metadata is present.
 * - When `Origin` is absent or `"null"`, `Sec-Fetch-Site` must be
 *   `"same-origin"`.
 */
export function isSameOriginBotConsentPost(request: Request): boolean {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin') {
    return false;
  }

  const origin = request.headers.get('origin');
  if (origin && origin !== 'null') {
    const expected = addressedOrigin(request);
    if (!expected) return false;
    try {
      return new URL(origin).origin === expected;
    } catch {
      return false;
    }
  }

  return fetchSite === 'same-origin';
}
