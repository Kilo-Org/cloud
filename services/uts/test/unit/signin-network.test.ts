import { describe, expect, it } from 'vitest';
import { requestNetwork } from '../../src/signin/network';

function requestNetworkWithCf(cf: unknown) {
  const request = new Request('https://uts.test/', {
    headers: { 'CF-Connecting-IP': '192.0.2.77', 'User-Agent': 'test-agent' },
  });
  Object.defineProperty(request, 'cf', { value: cf });
  return requestNetwork(request);
}

describe('request.cf network fields', () => {
  it('keeps valid sibling asn, country, and city when a single field is malformed', () => {
    const cases = [
      {
        cf: { asn: 0, country: 'DE', city: 'Berlin' },
        expected: { asn: null, country: 'DE', city: 'Berlin' },
      },
      {
        cf: { asn: 64500, country: 42, city: 'Berlin' },
        expected: { asn: 64500, country: null, city: 'Berlin' },
      },
      {
        cf: { asn: 64500, country: 'DE', city: null },
        expected: { asn: 64500, country: 'DE', city: null },
      },
    ];
    for (const { cf, expected } of cases) {
      expect(requestNetworkWithCf(cf)).toEqual({
        userAgent: 'test-agent',
        clientIp: '192.0.2.77',
        ...expected,
      });
    }
  });

  it('drops fields outside their column shapes while keeping valid siblings', () => {
    expect(
      requestNetworkWithCf({
        asn: 0,
        country: 'Germany',
        city: 'Berlin',
        extra: 'ignored',
      })
    ).toMatchObject({ asn: null, country: null, city: 'Berlin' });

    expect(
      requestNetworkWithCf({
        asn: 1.5,
        country: 'de',
        city: '',
      })
    ).toMatchObject({ asn: null, country: null, city: null });

    expect(
      requestNetworkWithCf({
        asn: 64500,
        country: 'DE',
        city: 'x'.repeat(129),
      })
    ).toMatchObject({ asn: 64500, country: 'DE', city: null });
  });

  it('treats a non-object request.cf as absent', () => {
    for (const cf of [null, 'not an object', 42, []]) {
      expect(requestNetworkWithCf(cf)).toMatchObject({
        asn: null,
        country: null,
        city: null,
      });
    }
  });
});
