jest.mock('next/headers', () => ({ headers: jest.fn() }));

import { describe, expect, it } from '@jest/globals';
import { headers } from 'next/headers';
import {
  approximateLocation,
  currentSignInMethodChangeAuditRequest,
  describeUserAgent,
} from '@/lib/auth/sign-in-method-change-request';

describe('describeUserAgent', () => {
  it('identifies HeadlessChrome user agents as Chrome instead of Safari', () => {
    const userAgent =
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36';

    expect(describeUserAgent(userAgent)).toBe('Chrome on Linux');
  });

  it.each([
    [
      'Chromium with Chrome token',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/131.0.0.0 Chrome/131.0.0.0 Safari/537.36',
    ],
    [
      'Chromium without Chrome token',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/131.0.0.0 Safari/537.36',
    ],
  ])('identifies %s user agents as Chromium instead of Safari', (_name, userAgent) => {
    expect(describeUserAgent(userAgent)).toBe('Chromium on Linux');
  });

  it.each([
    [
      'Chrome',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Chrome on Linux',
    ],
    [
      'Edge',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      'Edge on Linux',
    ],
    [
      'Opera',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/114.0.0.0',
      'Opera on Linux',
    ],
    [
      'Firefox',
      'Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0',
      'Firefox on Linux',
    ],
    [
      'CriOS',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1',
      'Chrome on iOS',
    ],
    [
      'Safari',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
      'Safari on macOS',
    ],
  ])('keeps the existing %s label', (_name, userAgent, expected) => {
    expect(describeUserAgent(userAgent)).toBe(expected);
  });

  it('returns null for null or empty user agents and falls back to one known part', () => {
    expect(describeUserAgent(null)).toBeNull();
    expect(describeUserAgent('')).toBeNull();
    expect(describeUserAgent('Chrome/131.0.0.0')).toBe('Chrome');
    expect(describeUserAgent('Linux')).toBe('Linux');
  });
});

describe('approximateLocation', () => {
  it('reads the Vercel geolocation headers', () => {
    const headers = new Headers({
      'x-vercel-ip-city': 'San%20Francisco',
      'x-vercel-ip-country': 'US',
    });

    expect(approximateLocation(headers)).toBe('San Francisco, US');
  });

  it('ignores the Cloudflare geolocation headers, which the client can send', () => {
    const headers = new Headers({ 'cf-ipcity': 'Springfield', 'cf-ipcountry': 'ZZ' });

    expect(approximateLocation(headers)).toBeNull();
  });
});

describe('currentSignInMethodChangeAuditRequest', () => {
  it('reads the route that the proxy forwards', async () => {
    jest
      .mocked(headers)
      .mockResolvedValue(new Headers({ 'x-pathname': '/api/auth/callback/github' }) as never);

    await expect(currentSignInMethodChangeAuditRequest()).resolves.toMatchObject({
      route: '/api/auth/callback/github',
    });
  });

  it('has no route outside a request scope', async () => {
    jest.mocked(headers).mockRejectedValue(new Error('outside a request scope'));

    await expect(currentSignInMethodChangeAuditRequest()).resolves.toEqual({ ip: null });
  });
});
