import { captureMessage } from '@sentry/nextjs';
import { checkRateLimit } from '@vercel/firewall';
import {
  __test__ as rateLimitTest,
  checkFirewallRateLimit,
  firewallRateLimitHeaders,
  firewallRateLimitRefusal,
} from './firewall-rate-limit';
import { retiredLegacyCredentialIssuanceResponse } from './legacy-credential-issuance';
import { AUTH_REFUSAL_CODES } from './refusal-codes';
import { DEVICE_AUTH_REFUSAL_CODES, deviceAuthRefusalCopy } from '@/lib/device-auth/refusal-codes';

jest.mock('@vercel/firewall', () => ({ checkRateLimit: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

const mockCheckRateLimit = jest.mocked(checkRateLimit);
const mockCaptureMessage = jest.mocked(captureMessage);

describe('firewallRateLimitHeaders', () => {
  test('extracts only host, x-real-ip, and x-forwarded-for and strips credentials', () => {
    const request = new Request('https://app.kilo.ai/api/pages-auth/organization-members', {
      headers: {
        host: 'custom.kilo.ai',
        'x-real-ip': '203.0.113.10',
        'x-forwarded-for': '203.0.113.10, 10.0.0.1',
        authorization: 'Bearer super-secret-token',
        cookie: 'session=secret-cookie; _vercel_jwt=jwt',
        'x-custom-secret': 'do-not-forward',
      },
    });

    const headers = firewallRateLimitHeaders(request);

    expect(headers).toEqual({
      host: 'custom.kilo.ai',
      'x-real-ip': '203.0.113.10',
      'x-forwarded-for': '203.0.113.10, 10.0.0.1',
    });
    expect(Object.keys(headers).sort()).toEqual(['host', 'x-forwarded-for', 'x-real-ip']);
    expect(headers).not.toHaveProperty('authorization');
    expect(headers).not.toHaveProperty('cookie');
  });

  test('falls back to request URL host when host header is absent and defaults missing IP headers', () => {
    const request = new Request('https://app.kilo.ai:8443/api/pages-auth/organization-members', {
      headers: {
        authorization: 'Bearer super-secret-token',
        cookie: 'session=secret-cookie',
      },
    });

    expect(firewallRateLimitHeaders(request)).toEqual({
      host: 'app.kilo.ai:8443',
      'x-real-ip': '',
      'x-forwarded-for': '',
    });
  });
});

describe('checkFirewallRateLimit', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    rateLimitTest.resetReportThrottle();
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('propagates thrown errors by default without reporting to Sentry', async () => {
    mockCheckRateLimit.mockRejectedValue(
      new Error("Unexpected rate-limit API response status 'device-auth-deny': 500")
    );

    await expect(
      checkFirewallRateLimit('device-auth-deny', {
        source: 'test_source',
        rateLimitKey: 'key-1',
      })
    ).rejects.toThrow("Unexpected rate-limit API response status 'device-auth-deny': 500");
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  test('strips credential-bearing headers from a full request before the firewall call', async () => {
    const request = new Request('https://app.kilo.ai/api/auth/native/token', {
      headers: {
        host: 'app.kilo.ai',
        authorization: 'Bearer super-secret-token',
        cookie: 'session=secret-cookie',
        'x-real-ip': '203.0.113.7',
        'x-forwarded-for': '203.0.113.7',
      },
    });

    await checkFirewallRateLimit('device-auth-deny', {
      source: 'test_source',
      request,
      rateLimitKey: 'key-1',
    });

    expect(mockCheckRateLimit).toHaveBeenCalledWith('device-auth-deny', {
      rateLimitKey: 'key-1',
      headers: {
        host: 'app.kilo.ai',
        'x-real-ip': '203.0.113.7',
        'x-forwarded-for': '203.0.113.7',
      },
    });
  });

  test('strips credential-bearing headers from a bare header collection', async () => {
    await checkFirewallRateLimit('device-auth-deny', {
      source: 'test_source',
      headers: new Headers({
        Authorization: 'Bearer super-secret-token',
        Cookie: 'session=secret-cookie',
        'X-Forwarded-For': '203.0.113.8',
      }),
      rateLimitKey: 'key-1',
    });

    expect(mockCheckRateLimit).toHaveBeenCalledWith('device-auth-deny', {
      rateLimitKey: 'key-1',
      headers: {
        host: '',
        'x-real-ip': '',
        'x-forwarded-for': '203.0.113.8',
      },
    });
  });

  test('returns limited by default when firewall responds blocked with rateLimited true', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true, error: 'blocked' });

    const result = await checkFirewallRateLimit('device-auth-deny', {
      source: 'test_source',
      rateLimitKey: 'key-1',
    });

    expect(result).toBe('limited');
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'device-auth-deny' could not be evaluated",
      { level: 'error', tags: { source: 'test_source' } }
    );
  });

  test('unavailableOnThrow catches throws, throttles Sentry reports per rule, and returns unavailable', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockCheckRateLimit.mockRejectedValue(
      new Error('fetch failed: internal secret should not be logged')
    );

    const first = await checkFirewallRateLimit('magic-link-email', {
      source: 'test_source',
      rateLimitKey: 'key-1',
      unavailableOnThrow: true,
    });
    const second = await checkFirewallRateLimit('magic-link-email', {
      source: 'test_source',
      rateLimitKey: 'key-1',
      unavailableOnThrow: true,
    });
    const otherRule = await checkFirewallRateLimit('native-token-user', {
      source: 'test_source',
      rateLimitKey: 'key-1',
      unavailableOnThrow: true,
    });

    expect(first).toBe('unavailable');
    expect(second).toBe('unavailable');
    expect(otherRule).toBe('unavailable');
    expect(mockCaptureMessage).toHaveBeenCalledTimes(2);
    expect(mockCaptureMessage).toHaveBeenNthCalledWith(
      1,
      "Firewall rate limit 'magic-link-email' request failed",
      { level: 'error', tags: { source: 'test_source' } }
    );
    expect(mockCaptureMessage).toHaveBeenNthCalledWith(
      2,
      "Firewall rate limit 'native-token-user' request failed",
      { level: 'error', tags: { source: 'test_source' } }
    );

    now += 60_000;
    const afterInterval = await checkFirewallRateLimit('magic-link-email', {
      source: 'test_source',
      rateLimitKey: 'key-1',
      unavailableOnThrow: true,
    });
    expect(afterInterval).toBe('unavailable');
    expect(mockCaptureMessage).toHaveBeenCalledTimes(3);
  });

  test('unavailableOnBlocked returns unavailable on blocked with rateLimited true and reports to Sentry', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true, error: 'blocked' });

    const result = await checkFirewallRateLimit('device-auth-deny', {
      source: 'test_source',
      rateLimitKey: 'key-1',
      unavailableOnBlocked: true,
    });

    expect(result).toBe('unavailable');
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'device-auth-deny' could not be evaluated",
      { level: 'error', tags: { source: 'test_source' } }
    );
  });

  test('does not leak wrapper-only flags into checkRateLimit options', async () => {
    const headers = { host: 'app.kilo.ai', 'x-real-ip': '203.0.113.10', 'x-forwarded-for': '' };

    await checkFirewallRateLimit('device-auth-deny', {
      source: 'test_source',
      headers,
      rateLimitKey: 'key-1',
      blockedMessage: 'custom message',
      unavailableOnThrow: true,
      unavailableOnBlocked: true,
    });

    expect(mockCheckRateLimit).toHaveBeenCalledWith('device-auth-deny', {
      headers,
      rateLimitKey: 'key-1',
    });
  });
});

describe('firewallRateLimitRefusal', () => {
  test('returns null when allowed', () => {
    expect(firewallRateLimitRefusal('allowed')).toBeNull();
  });

  test('maps limited to 429 with or without Retry-After', async () => {
    const withoutRetryAfter = firewallRateLimitRefusal('limited');
    expect(withoutRetryAfter?.status).toBe(429);
    expect(withoutRetryAfter?.headers.get('retry-after')).toBeNull();
    expect(await withoutRetryAfter?.json()).toEqual({ error: 'RATE_LIMITED' });

    const withRetryAfter = firewallRateLimitRefusal('limited', { retryAfterSeconds: 60 });
    expect(withRetryAfter?.status).toBe(429);
    expect(withRetryAfter?.headers.get('retry-after')).toBe('60');
    expect(await withRetryAfter?.json()).toEqual({ error: 'RATE_LIMITED' });
  });

  test('maps unavailable to 503 without Retry-After', async () => {
    const response = firewallRateLimitRefusal('unavailable', { retryAfterSeconds: 60 });
    expect(response?.status).toBe(503);
    expect(response?.headers.get('retry-after')).toBeNull();
    expect(await response?.json()).toEqual({ error: 'RATE_LIMIT_UNAVAILABLE' });
  });

  test('emits the shared refusal codes the device-auth client maps', async () => {
    expect(AUTH_REFUSAL_CODES).toEqual({
      rateLimited: 'RATE_LIMITED',
      rateLimitUnavailable: 'RATE_LIMIT_UNAVAILABLE',
      legacyCredentialIssuanceRetired: 'LEGACY_CREDENTIAL_ISSUANCE_RETIRED',
    });
    expect(DEVICE_AUTH_REFUSAL_CODES.rateLimited).toBe(AUTH_REFUSAL_CODES.rateLimited);
    expect(DEVICE_AUTH_REFUSAL_CODES.rateLimitUnavailable).toBe(
      AUTH_REFUSAL_CODES.rateLimitUnavailable
    );
    expect(DEVICE_AUTH_REFUSAL_CODES.legacyCredentialIssuanceRetired).toBe(
      AUTH_REFUSAL_CODES.legacyCredentialIssuanceRetired
    );
    expect(await firewallRateLimitRefusal('limited')?.json()).toEqual({
      error: AUTH_REFUSAL_CODES.rateLimited,
    });
    expect(await firewallRateLimitRefusal('unavailable')?.json()).toEqual({
      error: AUTH_REFUSAL_CODES.rateLimitUnavailable,
    });
    expect(await retiredLegacyCredentialIssuanceResponse().json()).toEqual({
      error: AUTH_REFUSAL_CODES.legacyCredentialIssuanceRetired,
    });
    expect(deviceAuthRefusalCopy(AUTH_REFUSAL_CODES.rateLimitUnavailable)).toBeDefined();
    expect(deviceAuthRefusalCopy(AUTH_REFUSAL_CODES.legacyCredentialIssuanceRetired)).toBeDefined();
  });
});
