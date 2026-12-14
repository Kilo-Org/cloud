import { checkRateLimit } from '@vercel/firewall';
import { captureMessage } from '@sentry/nextjs';
import { createHmac } from 'node:crypto';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

jest.mock('@vercel/firewall', () => ({ checkRateLimit: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

import {
  isNativeTokenAddressRateLimited,
  isNativeTokenUserRateLimited,
} from './native-token-rate-limit';
import { __test__ as rateLimitTest } from './firewall-rate-limit';

const mockCheckRateLimit = jest.mocked(checkRateLimit);
const mockCaptureMessage = jest.mocked(captureMessage);

function createRequest(headers: Record<string, string> = {}): Request {
  return new Request('http://localhost:3000/api/auth/native/token', { method: 'POST', headers });
}

describe('native token rate limits', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    rateLimitTest.resetReportThrottle();
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false });
  });

  it('counts the address limit on the first platform hop', async () => {
    const request = createRequest({
      'x-vercel-forwarded-for': '203.0.113.7, 10.0.0.1',
      'x-forwarded-for': '192.0.2.11, 10.0.0.2',
      'x-real-ip': '198.51.100.4',
    });

    await isNativeTokenAddressRateLimited(request);

    expect(mockCheckRateLimit).toHaveBeenCalledWith('native-token-address', {
      headers: {
        host: 'localhost:3000',
        'x-forwarded-for': '192.0.2.11, 10.0.0.2',
        'x-real-ip': '198.51.100.4',
      },
      rateLimitKey: 'native-token-address:203.0.113.7',
    });
  });

  it('falls back to the real-ip header, then to an opaque key', async () => {
    const realIp = createRequest({ 'x-real-ip': '198.51.100.4', 'x-forwarded-for': '192.0.2.11' });
    await isNativeTokenAddressRateLimited(realIp);
    expect(mockCheckRateLimit).toHaveBeenLastCalledWith('native-token-address', {
      headers: {
        host: 'localhost:3000',
        'x-forwarded-for': '192.0.2.11',
        'x-real-ip': '198.51.100.4',
      },
      rateLimitKey: 'native-token-address:198.51.100.4',
    });

    const forwardedOnly = createRequest({ 'x-forwarded-for': '192.0.2.11' });
    await isNativeTokenAddressRateLimited(forwardedOnly);
    expect(mockCheckRateLimit).toHaveBeenLastCalledWith('native-token-address', {
      headers: {
        host: 'localhost:3000',
        'x-forwarded-for': '192.0.2.11',
        'x-real-ip': '',
      },
      rateLimitKey: 'native-token-address:unknown',
    });

    const bare = createRequest();
    await isNativeTokenAddressRateLimited(bare);
    expect(mockCheckRateLimit).toHaveBeenLastCalledWith('native-token-address', {
      headers: { host: 'localhost:3000', 'x-forwarded-for': '', 'x-real-ip': '' },
      rateLimitKey: 'native-token-address:unknown',
    });
  });

  it('reports the address verdict', async () => {
    expect(await isNativeTokenAddressRateLimited(createRequest())).toBe(false);

    mockCheckRateLimit.mockResolvedValue({ rateLimited: true });

    expect(await isNativeTokenAddressRateLimited(createRequest())).toBe(true);
  });

  it('refuses the exchange when the address rule is not configured', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false, error: 'not-found' });

    expect(await isNativeTokenAddressRateLimited(createRequest())).toBe(true);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'native-token-address' is not configured",
      { level: 'error', tags: { source: 'native_token_rate_limit' } }
    );
  });

  it('refuses an answer the firewall blocks and reports it', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true, error: 'blocked' });

    expect(await isNativeTokenAddressRateLimited(createRequest())).toBe(true);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'native-token-address' did not permit the exchange",
      { level: 'error', tags: { source: 'native_token_rate_limit' } }
    );
  });

  it('keeps the transient-fault behaviour of the address rule', async () => {
    mockCheckRateLimit.mockRejectedValue(new Error('firewall unreachable'));

    await expect(isNativeTokenAddressRateLimited(createRequest())).rejects.toThrow(
      'firewall unreachable'
    );
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it('keys the account limit on an opaque digest of the user id', async () => {
    const request = createRequest();
    const digest = createHmac('sha256', getEnvVariable('NEXTAUTH_SECRET'))
      .update('user-1')
      .digest('base64url');

    await isNativeTokenUserRateLimited(request, 'user-1');

    expect(mockCheckRateLimit).toHaveBeenCalledWith('native-token-user', {
      headers: { host: 'localhost:3000', 'x-forwarded-for': '', 'x-real-ip': '' },
      rateLimitKey: `native-token-user:${digest}`,
    });
    expect(mockCheckRateLimit.mock.calls[0][1]?.rateLimitKey).not.toContain('user-1');
  });

  it('keeps distinct accounts on distinct buckets', async () => {
    await isNativeTokenUserRateLimited(createRequest(), 'user-1');
    await isNativeTokenUserRateLimited(createRequest(), 'user-2');

    const [first, second] = mockCheckRateLimit.mock.calls.map(call => call[1]?.rateLimitKey);
    expect(first).not.toBe(second);
  });

  it('reports a missing account rule and lets the exchange finish', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false, error: 'not-found' });

    expect(await isNativeTokenUserRateLimited(createRequest(), 'user-1')).toBe(false);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'native-token-user' is not configured",
      { level: 'error', tags: { source: 'native_token_rate_limit' } }
    );
  });

  it('reports an account answer the firewall could not evaluate and keeps the answer', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true, error: 'blocked' });

    expect(await isNativeTokenUserRateLimited(createRequest(), 'user-1')).toBe(true);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'native-token-user' could not be evaluated",
      { level: 'error', tags: { source: 'native_token_rate_limit' } }
    );
  });

  it('lets the exchange finish on a blocked account answer that is not limited', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false, error: 'blocked' });

    expect(await isNativeTokenUserRateLimited(createRequest(), 'user-1')).toBe(false);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'native-token-user' could not be evaluated",
      { level: 'error', tags: { source: 'native_token_rate_limit' } }
    );
    expect(mockCaptureMessage).not.toHaveBeenCalledWith(
      "Firewall rate limit 'native-token-user' is not configured",
      { level: 'error', tags: { source: 'native_token_rate_limit' } }
    );
  });
});
