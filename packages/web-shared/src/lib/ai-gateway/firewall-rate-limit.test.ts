import { describe, expect, it, beforeEach } from '@jest/globals';

jest.mock('@vercel/firewall', () => ({ checkRateLimit: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

import { checkRateLimit } from '@vercel/firewall';
import { captureMessage } from '@sentry/nextjs';
import { NextRequest } from 'next/server';
import { isFirewallRateLimited } from './firewall-rate-limit';

const mockCheckRateLimit = jest.mocked(checkRateLimit);
const mockCaptureMessage = jest.mocked(captureMessage);
const request = new NextRequest('https://gateway.example.com/api/gateway/chat/completions', {
  headers: {
    authorization: 'Bearer token',
    host: 'gateway.example.com',
    'x-forwarded-for': '192.0.2.1',
    'x-real-ip': '192.0.2.1',
  },
});

describe('isFirewallRateLimited', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('counts the key within the rule and passes on no credentials', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true });

    await expect(
      isFirewallRateLimited(request, {
        id: 'gateway-inference',
        key: 'ip:192.0.2.1',
        sentrySource: 'a',
      })
    ).resolves.toBe(true);

    expect(mockCheckRateLimit).toHaveBeenCalledWith('gateway-inference', {
      headers: {
        host: 'gateway.example.com',
        'x-forwarded-for': '192.0.2.1',
        'x-real-ip': '192.0.2.1',
      },
      rateLimitKey: 'gateway-inference:ip:192.0.2.1',
    });
  });

  it('throttles missing-rule reports per rule, so one missing rule cannot hide another', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false, error: 'not-found' });

    await isFirewallRateLimited(request, {
      id: 'free-model-inference',
      key: 'k1',
      sentrySource: 'b',
    });
    await isFirewallRateLimited(request, {
      id: 'free-model-inference',
      key: 'k2',
      sentrySource: 'b',
    });
    await isFirewallRateLimited(request, {
      id: 'free-model-inference-user',
      key: 'k1',
      sentrySource: 'c',
    });

    expect(mockCaptureMessage).toHaveBeenCalledTimes(2);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'free-model-inference' is not configured",
      { level: 'error', tags: { source: 'b' } }
    );
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'free-model-inference-user' is not configured",
      { level: 'error', tags: { source: 'c' } }
    );
  });
});
