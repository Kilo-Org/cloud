import { beforeEach, describe, expect, it } from '@jest/globals';

jest.mock('@vercel/firewall', () => ({ checkRateLimit: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

import { checkRateLimit } from '@vercel/firewall';
import { captureMessage } from '@sentry/nextjs';
import {
  __test__,
  checkFirewallRateLimit,
  firewallRateLimitHeaders,
  firewallRateLimitHeadersFrom,
  reportFirewallRateLimitIssue,
} from './firewall-rate-limit';

const mockCheckRateLimit = jest.mocked(checkRateLimit);
const mockCaptureMessage = jest.mocked(captureMessage);

describe('firewallRateLimitHeaders', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __test__.resetReportThrottle();
  });

  it('keeps only the routing allowlist and strips credential-bearing headers', () => {
    const request = new Request('https://app.kilo.ai/api/auth/native/token', {
      headers: {
        host: 'custom.kilo.ai',
        'x-real-ip': '203.0.113.10',
        'x-forwarded-for': '203.0.113.10, 10.0.0.1',
        authorization: 'placeholder',
        cookie: 'placeholder',
        'x-custom-secret': 'placeholder',
      },
    });

    const headers = firewallRateLimitHeaders(request);

    expect(headers).toEqual({
      host: 'custom.kilo.ai',
      'x-real-ip': '203.0.113.10',
      'x-forwarded-for': '203.0.113.10, 10.0.0.1',
    });
    expect(Object.keys(headers).sort()).toEqual(['host', 'x-forwarded-for', 'x-real-ip']);
  });

  it('falls back to the request URL host and defaults missing address headers', () => {
    const request = new Request('https://app.kilo.ai:8443/api/auth/native/token', {
      headers: {
        authorization: 'placeholder',
        cookie: 'placeholder',
      },
    });

    expect(firewallRateLimitHeaders(request)).toEqual({
      host: 'app.kilo.ai:8443',
      'x-real-ip': '',
      'x-forwarded-for': '',
    });
  });

  it('reads Headers-compatible wrapper objects through their get accessor', () => {
    const wrappedHeaders = {
      get: (name: string) => {
        const values: Record<string, string> = {
          host: 'wrapper.kilo.ai',
          'x-real-ip': '203.0.113.12',
          'x-forwarded-for': '203.0.113.12, 10.0.0.1',
          authorization: 'placeholder',
        };
        return values[name] ?? null;
      },
    };

    expect(firewallRateLimitHeadersFrom(wrappedHeaders as unknown as Headers)).toEqual({
      host: 'wrapper.kilo.ai',
      'x-real-ip': '203.0.113.12',
      'x-forwarded-for': '203.0.113.12, 10.0.0.1',
    });
  });

  it('applies the allowlist to bare headers case-insensitively', () => {
    expect(
      firewallRateLimitHeadersFrom(
        {
          Host: 'custom.kilo.ai',
          'X-Real-IP': '203.0.113.11',
          'X-Forwarded-For': ['203.0.113.11', '10.0.0.1'],
          Authorization: 'placeholder',
          Cookie: 'placeholder',
        },
        'fallback.kilo.ai'
      )
    ).toEqual({
      host: 'custom.kilo.ai',
      'x-real-ip': '203.0.113.11',
      'x-forwarded-for': '203.0.113.11',
    });
  });
});

describe('checkFirewallRateLimit', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __test__.resetReportThrottle();
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false });
  });

  it('throws when the caller requires a host and none can be resolved', async () => {
    await expect(
      checkFirewallRateLimit('device-auth-deny', {
        source: 'test_source',
        request: { headers: new Headers(), url: '' },
        requireHost: true,
      })
    ).rejects.toThrow("Cannot check the 'device-auth-deny' rate limit without a host header");
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  it('uses the resolved URL host when the host header is absent', async () => {
    await checkFirewallRateLimit('device-auth-deny', {
      source: 'test_source',
      request: {
        headers: new Headers({ authorization: 'placeholder' }),
        url: 'https://app.kilo.ai/api/auth/native/token',
      },
      rateLimitKey: 'key-1',
      requireHost: true,
    });

    expect(mockCheckRateLimit).toHaveBeenCalledWith('device-auth-deny', {
      rateLimitKey: 'key-1',
      headers: { host: 'app.kilo.ai', 'x-real-ip': '', 'x-forwarded-for': '' },
    });
  });

  it('shares one reset report throttle between direct reports and missing-rule checks', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false, error: 'not-found' });

    reportFirewallRateLimitIssue(
      'magic-link-email',
      'test_source',
      "Firewall rate limit 'magic-link-email' is not configured"
    );
    await checkFirewallRateLimit('magic-link-email', {
      source: 'test_source',
      rateLimitKey: 'key-1',
    });
    await checkFirewallRateLimit('native-token-user', {
      source: 'test_source',
      rateLimitKey: 'key-1',
    });

    expect(mockCaptureMessage).toHaveBeenCalledTimes(2);

    __test__.resetReportThrottle();
    await checkFirewallRateLimit('magic-link-email', {
      source: 'test_source',
      rateLimitKey: 'key-1',
    });
    expect(mockCaptureMessage).toHaveBeenCalledTimes(3);
  });

  it('reports blocked answers with the rule source and supports unavailableOnBlocked', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true, error: 'blocked' });

    await expect(
      checkFirewallRateLimit('device-auth-deny', {
        source: 'test_source',
        rateLimitKey: 'key-1',
        unavailableOnBlocked: true,
      })
    ).resolves.toBe('unavailable');
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'device-auth-deny' could not be evaluated",
      { level: 'error', tags: { source: 'test_source' } }
    );
  });
});
