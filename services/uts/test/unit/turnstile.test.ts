import { afterEach, describe, expect, it, vi } from 'vitest';
import { turnstileCheck } from '../../src/signin/email/turnstile';

/**
 * The Turnstile siteverify call: secret-bearing, so a redirect must never re-POST it to another
 * origin. Workerd rejects `redirect: 'error'`, so the check sends with `manual` and refuses
 * any 3xx answer instead of following it.
 */

const SETTINGS = {
  siteKey: '0x4AAAAAAA-test_key',
  secretKey: 'synthetic-turnstile-secret',
  verifyUrl: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
};
const HOSTNAME = 'example.test';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('turnstileCheck', () => {
  it('sends the siteverify request with redirect manual and passes a valid answer', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const redirects: (RequestRedirect | undefined)[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      redirects.push(init?.redirect);
      return Response.json({
        success: true,
        'error-codes': [],
        hostname: HOSTNAME,
        action: 'email-sign-in',
      });
    };
    const check = turnstileCheck(SETTINGS, HOSTNAME, fetcher);
    expect(await check('synthetic-turnstile-token', '203.0.113.77')).toBe('passed');
    expect(redirects).toEqual(['manual']);
  });

  it('refuses a 3xx siteverify answer without following the redirect', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const redirects: (RequestRedirect | undefined)[] = [];
    const urls: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      redirects.push(init?.redirect);
      urls.push(input instanceof Request ? input.url : input.toString());
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://redirect.invalid/siteverify' },
      });
    };
    const check = turnstileCheck(SETTINGS, HOSTNAME, fetcher);
    expect(await check('synthetic-turnstile-token', null)).toBe('retryable');
    expect(urls).toEqual([SETTINGS.verifyUrl]);
    expect(redirects).toEqual(['manual']);
  });
});
