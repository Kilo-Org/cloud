import { describe, expect, it, beforeEach } from '@jest/globals';

jest.mock('@vercel/firewall', () => ({ checkRateLimit: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

import { checkRateLimit } from '@vercel/firewall';
import { captureMessage } from '@sentry/nextjs';
import { NextRequest } from 'next/server';
import { __test__ as sharedRateLimitTest } from '../firewall-rate-limit';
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
    sharedRateLimitTest.resetReportThrottle();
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

  it('throws when no host can be resolved', async () => {
    await expect(
      isFirewallRateLimited(
        { headers: new Headers(), url: '' },
        { id: 'gateway-inference', key: 'user-1', sentrySource: 'gateway_inference' }
      )
    ).rejects.toThrow("Cannot check the 'gateway-inference' rate limit without a host header");
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  it('reports blocked answers through the shared throttle and resets between checks', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true, error: 'blocked' });

    await expect(
      isFirewallRateLimited(request, {
        id: 'gateway-inference',
        key: 'user-1',
        sentrySource: 'gateway_inference',
      })
    ).resolves.toBe(true);
    await isFirewallRateLimited(request, {
      id: 'gateway-inference',
      key: 'user-2',
      sentrySource: 'gateway_inference',
    });

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'gateway-inference' could not be evaluated",
      { level: 'error', tags: { source: 'gateway_inference' } }
    );

    sharedRateLimitTest.resetReportThrottle();
    await isFirewallRateLimited(request, {
      id: 'gateway-inference',
      key: 'user-3',
      sentrySource: 'gateway_inference',
    });
    expect(mockCaptureMessage).toHaveBeenCalledTimes(2);
  });
});
