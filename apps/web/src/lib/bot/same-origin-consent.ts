import { APP_URL } from '@kilocode/web-shared/lib/constants';

/**
 * Require a same-origin POST from a bot consent page.
 *
 * Bot consent GET pages send `Referrer-Policy: no-referrer` so signed link
 * tokens and states never leak in `Referer` headers. Under the Fetch
 * specification, `no-referrer` makes browsers send `Origin: null` on the
 * page's own same-origin form POST.
 *
 * - A non-`"null"` `Origin` must match `APP_URL` and agree with
 *   `Sec-Fetch-Site` when Fetch Metadata is present.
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
    try {
      return new URL(origin).origin === new URL(APP_URL).origin;
    } catch {
      return false;
    }
  }

  return fetchSite === 'same-origin';
}
