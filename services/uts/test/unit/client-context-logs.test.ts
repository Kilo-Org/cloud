import { describe, expect, it } from 'vitest';
import type { ClientGeoContext } from '@kilocode/worker-utils/client-geo';
import { turnstileLogLine } from '../../src/signin/email/turnstile';
import { signInOutcomeLine } from '../../src/signin/flows';

const GEO: ClientGeoContext = {
  cfAsn: 64512,
  cfCountry: 'US',
  clientIpHash: '0123456789abcdef',
};

describe('turnstileLogLine', () => {
  it('carries the outcome, the fixed reason and the privacy-safe client context', () => {
    const line = turnstileLogLine('refused', 'not_passed', ['invalid-input-response'], GEO);
    expect(line).toEqual({
      event: 'uts.signin.turnstile',
      outcome: 'refused',
      reason: 'not_passed',
      errorCodes: ['invalid-input-response'],
      cfAsn: 64512,
      cfCountry: 'US',
      clientIpHash: '0123456789abcdef',
    });
  });

  it('drops a malformed Cloudflare error code and keeps the line shape when there is no context', () => {
    const line = turnstileLogLine('retryable', 'unreachable', ['Bad Code', 'internal-error']);
    expect(line).toEqual({
      event: 'uts.signin.turnstile',
      outcome: 'retryable',
      reason: 'unreachable',
      errorCodes: ['internal-error'],
    });
    expect(line).not.toHaveProperty('cfAsn');
    expect(line).not.toHaveProperty('clientIpHash');
  });
});

describe('signInOutcomeLine', () => {
  it('carries the method, provider, outcome and the privacy-safe client context', () => {
    const line = signInOutcomeLine('email', null, 'rate_limited', GEO);
    expect(line).toEqual({
      event: 'uts.signin.outcome',
      method: 'email',
      provider: null,
      outcome: 'rate_limited',
      cfAsn: 64512,
      cfCountry: 'US',
      clientIpHash: '0123456789abcdef',
    });
    expect(JSON.stringify(line)).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
  });
});
