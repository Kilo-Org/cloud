import { describe, expect, it } from 'vitest';
import { PROVIDER_UNAVAILABLE_DIAGNOSTIC, THROTTLE_DIAGNOSTIC } from './kilo-events';
import { isUnbilledTransientProviderResult } from './cli-runner';
import { unsupportedRejection } from './profile-failure';

describe('canonical transient provider diagnostics', () => {
  const canonicalDiagnostics = [
    'Too Many Requests',
    'HTTP 429',
    'rate limited',
    'provider throttle',
    'HTTP 502',
    'status: 502',
    'code: 503',
    'Internal Server Error',
    'Bad Gateway',
    'Service Unavailable',
    'Gateway Timeout',
    'Temporarily Unavailable',
    'model overloaded',
    'overloaded_error',
    'HTTP 503_error',
  ];

  it.each(canonicalDiagnostics)('classifies %j as transient in both paths', diagnostic => {
    expect(
      THROTTLE_DIAGNOSTIC.test(diagnostic) || PROVIDER_UNAVAILABLE_DIAGNOSTIC.test(diagnostic)
    ).toBe(true);
    expect(
      isUnbilledTransientProviderResult({
        text: '',
        stderrTail: diagnostic,
        costUsd: 0,
        exitCode: 1,
        lastEventTypes: ['error'],
        timedOut: false,
      })
    ).toBe(true);
    const rows = Array.from({ length: 20 }, () => ({ error: diagnostic, timed_out: 0 }));
    expect(unsupportedRejection(rows)).toBeNull();
  });

  it('still classifies repeated capability rejections as unsupported', () => {
    const rows = Array.from({ length: 20 }, () => ({
      error: 'model does not support tool calls',
      timed_out: 0,
    }));
    expect(unsupportedRejection(rows)?.failureClass).toBe('unsupported');
  });
});
