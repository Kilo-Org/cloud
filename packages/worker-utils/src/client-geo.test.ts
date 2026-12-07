import { describe, expect, it } from 'vitest';
import { clientGeoContext } from './client-geo';

const AT = new Date('2026-12-07T12:00:00.000Z');

function request(headers: Record<string, string>, cf?: unknown) {
  return { headers: new Headers(headers), cf };
}

describe('clientGeoContext', () => {
  it('returns the ASN, the country and a hash that cannot carry the address', async () => {
    const geo = await clientGeoContext(
      request({ 'cf-connecting-ip': '203.0.113.77' }, { asn: 64512, country: 'US' }),
      { at: AT }
    );
    expect(geo.cfAsn).toBe(64512);
    expect(geo.cfCountry).toBe('US');
    expect(geo.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(geo)).not.toContain('203.0.113.77');
  });

  it('groups one network together and keeps another network apart', async () => {
    const geo = (ip: string) =>
      clientGeoContext(request({ 'cf-connecting-ip': ip }), { at: AT }).then(g => g.clientIpHash);
    expect(await geo('203.0.113.10')).toBe(await geo('203.0.113.200'));
    expect(await geo('203.0.113.10')).not.toBe(await geo('198.51.100.10'));
  });

  it('rotates the hash with the UTC day', async () => {
    const first = await clientGeoContext(request({ 'cf-connecting-ip': '203.0.113.10' }), {
      at: new Date('2026-12-07T23:59:59.000Z'),
    });
    const next = await clientGeoContext(request({ 'cf-connecting-ip': '203.0.113.10' }), {
      at: new Date('2026-12-08T00:00:01.000Z'),
    });
    expect(first.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
    expect(next.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
    expect(first.clientIpHash).not.toBe(next.clientIpHash);
  });

  it('groups IPv6 by its /48 and treats an IPv4-mapped address as IPv4', async () => {
    const hash = (ip: string) =>
      clientGeoContext(request({ 'cf-connecting-ip': ip }), { at: AT }).then(g => g.clientIpHash);
    expect(await hash('2001:db8:abcd:1::1')).toBe(await hash('2001:db8:abcd:ffff::2'));
    expect(await hash('2001:db8:abcd::1')).not.toBe(await hash('2001:db8:abce::1'));
    expect(await hash('::ffff:203.0.113.9')).toBe(await hash('203.0.113.9'));
    expect(await hash('::ffff:203.0.113.9')).toBe(await hash('::ffff:203.0.113.10'));
    expect(await hash('::ffff:203.0.113.9')).not.toBe(await hash('198.51.100.9'));
  });

  it('drops an address it cannot parse and any malformed edge context', async () => {
    const geo = await clientGeoContext(
      request({ 'cf-connecting-ip': 'not-an-address' }, { asn: -1, country: 'usa' })
    );
    expect(geo).toEqual({ cfAsn: null, cfCountry: null, clientIpHash: null });
    expect(await clientGeoContext(request({}))).toEqual({
      cfAsn: null,
      cfCountry: null,
      clientIpHash: null,
    });
  });

  it('accepts an abbreviated IPv6 address and rejects an over-long one', async () => {
    const abbreviated = await clientGeoContext(request({ 'cf-connecting-ip': '2001:db8::1' }), {
      at: AT,
    });
    expect(abbreviated.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
    const overlong = await clientGeoContext(
      request({ 'cf-connecting-ip': '2001:db8:1:2:3:4:5:6:7' }),
      { at: AT }
    );
    expect(overlong.clientIpHash).toBeNull();
  });
});
