import { describe, expect, it } from 'vitest';
import { clientGeoContext } from './client-geo';

const AT = new Date('2026-12-07T12:00:00.000Z');
const KEY = 'client-geo-test-key';

function request(headers: Record<string, string>, cf?: unknown) {
  return { headers: new Headers(headers), cf };
}

function hashOf(ip: string, key = KEY) {
  return clientGeoContext(request({ 'cf-connecting-ip': ip }), { at: AT, hashKey: key }).then(
    geo => geo.clientIpHash
  );
}

describe('clientGeoContext', () => {
  it('returns the ASN, the country and a hash that cannot carry the address', async () => {
    const geo = await clientGeoContext(
      request({ 'cf-connecting-ip': '203.0.113.77' }, { asn: 64512, country: 'US' }),
      { at: AT, hashKey: KEY }
    );
    expect(geo.cfAsn).toBe(64512);
    expect(geo.cfCountry).toBe('US');
    expect(geo.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(geo)).not.toContain('203.0.113.77');
  });

  it('omits the network hash without a key and never falls back to an unkeyed digest', async () => {
    const geo = await clientGeoContext(
      request({ 'cf-connecting-ip': '203.0.113.77' }, { asn: 64512, country: 'US' }),
      { at: AT }
    );
    expect(geo).toEqual({ cfAsn: 64512, cfCountry: 'US', clientIpHash: null });
    expect(
      (
        await clientGeoContext(request({ 'cf-connecting-ip': '203.0.113.77' }), {
          at: AT,
          hashKey: '',
        })
      ).clientIpHash
    ).toBeNull();
  });

  it('changes the hash with the key, so a reader without the secret cannot reproduce it', async () => {
    const keyed = await hashOf('203.0.113.10');
    expect(keyed).toMatch(/^[0-9a-f]{16}$/);
    expect(await hashOf('203.0.113.10', 'another-client-geo-key')).not.toBe(keyed);
  });

  it('groups one network together and keeps another network apart', async () => {
    expect(await hashOf('203.0.113.10')).toBe(await hashOf('203.0.113.200'));
    expect(await hashOf('203.0.113.10')).not.toBe(await hashOf('198.51.100.10'));
  });

  it('rotates the hash with the UTC day', async () => {
    const first = await clientGeoContext(request({ 'cf-connecting-ip': '203.0.113.10' }), {
      at: new Date('2026-12-07T23:59:59.000Z'),
      hashKey: KEY,
    });
    const next = await clientGeoContext(request({ 'cf-connecting-ip': '203.0.113.10' }), {
      at: new Date('2026-12-08T00:00:01.000Z'),
      hashKey: KEY,
    });
    expect(first.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
    expect(next.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
    expect(first.clientIpHash).not.toBe(next.clientIpHash);
  });

  it('groups IPv6 by its /48 and treats an IPv4-mapped address as IPv4', async () => {
    expect(await hashOf('2001:db8:abcd:1::1')).toBe(await hashOf('2001:db8:abcd:ffff::2'));
    expect(await hashOf('2001:db8:abcd::1')).not.toBe(await hashOf('2001:db8:abce::1'));
    expect(await hashOf('::ffff:203.0.113.9')).toBe(await hashOf('203.0.113.9'));
    expect(await hashOf('::ffff:203.0.113.9')).toBe(await hashOf('::ffff:203.0.113.10'));
    expect(await hashOf('::ffff:203.0.113.9')).not.toBe(await hashOf('198.51.100.9'));
  });

  it('accepts a dotted IPv4 tail only at the end of an IPv6 address', async () => {
    const ip = (value: string) =>
      clientGeoContext(request({ 'cf-connecting-ip': value }), { at: AT, hashKey: KEY }).then(
        geo => geo.clientIpHash
      );
    expect(await ip('2001:db8:abcd::203.0.113.9')).toMatch(/^[0-9a-f]{16}$/);
    expect(await ip('203.0.113.9::')).toBeNull();
    expect(await ip('::203.0.113.9:1')).toBeNull();
    expect(await ip('2001:db8:203.0.113.9:abcd::1')).toBeNull();
  });

  it('requires canonical dotted-decimal octets', async () => {
    const ip = (value: string) =>
      clientGeoContext(request({ 'cf-connecting-ip': value }), { at: AT, hashKey: KEY }).then(
        geo => geo.clientIpHash
      );
    expect(await ip('203.0.113.09')).toBeNull();
    expect(await ip('203.0.113.256')).toBeNull();
    expect(await ip('::ffff:203.0.113.09')).toBeNull();
    expect(await ip('203.0.113.0')).toMatch(/^[0-9a-f]{16}$/);
  });

  it('keeps a valid country when the ASN is malformed and a valid ASN when the country is', async () => {
    const badAsn = await clientGeoContext(
      request({ 'cf-connecting-ip': '203.0.113.10' }, { asn: -1, country: 'US' }),
      { at: AT, hashKey: KEY }
    );
    expect(badAsn).toMatchObject({ cfAsn: null, cfCountry: 'US' });
    const badCountry = await clientGeoContext(
      request({ 'cf-connecting-ip': '203.0.113.10' }, { asn: 64512, country: 'usa' }),
      { at: AT, hashKey: KEY }
    );
    expect(badCountry).toMatchObject({ cfAsn: 64512, cfCountry: null });
  });

  it('drops an address it cannot parse and any malformed edge context', async () => {
    const geo = await clientGeoContext(
      request({ 'cf-connecting-ip': 'not-an-address' }, { asn: -1, country: 'usa' }),
      { at: AT, hashKey: KEY }
    );
    expect(geo).toEqual({ cfAsn: null, cfCountry: null, clientIpHash: null });
    expect(await clientGeoContext(request({}), { at: AT, hashKey: KEY })).toEqual({
      cfAsn: null,
      cfCountry: null,
      clientIpHash: null,
    });
  });

  it('accepts an abbreviated IPv6 address and rejects an over-long one', async () => {
    const abbreviated = await clientGeoContext(request({ 'cf-connecting-ip': '2001:db8::1' }), {
      at: AT,
      hashKey: KEY,
    });
    expect(abbreviated.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
    const overlong = await clientGeoContext(
      request({ 'cf-connecting-ip': '2001:db8:1:2:3:4:5:6:7' }),
      { at: AT, hashKey: KEY }
    );
    expect(overlong.clientIpHash).toBeNull();
  });
});
