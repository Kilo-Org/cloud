import { NextRequest, NextResponse } from 'next/server';
import type { NextFetchEvent } from 'next/server';
import { withPaymentReturnUrlCookie } from './withPaymentReturnUrlCookie';
import { PAYMENT_RETURN_URL_COOKIE_NAME } from '@/lib/payment-return-url-cookie';

const nextFetchEvent = {} as NextFetchEvent;

function run(url: string, cookie?: string) {
  const middleware = withPaymentReturnUrlCookie(async () => NextResponse.next());
  const headers: Record<string, string> = {};
  if (cookie !== undefined) {
    headers.cookie = `${PAYMENT_RETURN_URL_COOKIE_NAME}=${encodeURIComponent(cookie)}`;
  }
  const request = new NextRequest(url, { headers });
  return middleware(request, nextFetchEvent);
}

describe('withPaymentReturnUrlCookie', () => {
  test('clears the payment return URL cookie on the top-up success page', async () => {
    const response = await run(
      'https://example.test/payments/topup/success?session_id=cs_test',
      '/claw'
    );
    const cookies = response?.headers.getSetCookie() ?? [];
    const clearCookie = cookies.find(cookie =>
      cookie.startsWith(`${PAYMENT_RETURN_URL_COOKIE_NAME}=;`)
    );
    expect(clearCookie).toBeDefined();
    expect(clearCookie).toMatch(/Max-Age=0/i);
    expect(clearCookie).toMatch(/Path=\//i);
  });

  test('clears the cookie for a trailing-slash success path', async () => {
    const response = await run('https://example.test/payments/topup/success/', '/claw');
    const cookies = response?.headers.getSetCookie() ?? [];
    expect(
      cookies.some(
        cookie =>
          cookie.startsWith(`${PAYMENT_RETURN_URL_COOKIE_NAME}=;`) && /Max-Age=0/i.test(cookie)
      )
    ).toBe(true);
  });

  test('keeps the cookie on other routes', async () => {
    const response = await run('https://example.test/credits', '/claw');
    expect(response?.headers.getSetCookie() ?? []).toEqual([]);
  });

  test('does not emit a cookie header when no return URL cookie was sent', async () => {
    const response = await run('https://example.test/payments/topup/success?session_id=cs_test');
    expect(response?.headers.getSetCookie() ?? []).toEqual([]);
  });
});
