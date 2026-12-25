import {
  GATEWAY_HEADER_VALUE_MAX_LENGTH,
  MAX_DECIDE_METADATA_LENGTH,
  MAX_PARENT_SESSION_ID_LENGTH,
} from '@kilocode/auto-routing-contracts';
import {
  clientIpLiteral,
  GATEWAY_HEADER_VALUE_MAX_LENGTH as WEB_SHARED_HEADER_LIMIT,
} from './header-limits';

describe('header limits', () => {
  it('keeps the canonical gateway header cap at 500 characters', () => {
    expect(GATEWAY_HEADER_VALUE_MAX_LENGTH).toBe(500);
  });

  it('lets the auto-routing contracts accept every header value the gateway accepts', () => {
    expect(MAX_PARENT_SESSION_ID_LENGTH).toBe(GATEWAY_HEADER_VALUE_MAX_LENGTH);
    expect(MAX_DECIDE_METADATA_LENGTH).toBe(GATEWAY_HEADER_VALUE_MAX_LENGTH);
    expect(WEB_SHARED_HEADER_LIMIT).toBe(GATEWAY_HEADER_VALUE_MAX_LENGTH);
  });
});

describe('clientIpLiteral', () => {
  it('keeps the first hop when it is a public IPv6 literal', () => {
    expect(clientIpLiteral('2606:4700::1, 203.0.113.10')).toBe('2606:4700::1');
  });

  it('drops brackets and a port from the first hop', () => {
    expect(clientIpLiteral('[2606:4700::1]:443, 203.0.113.10')).toBe('2606:4700::1');
  });

  it('records no address for non-public, scoped, invalid, blank, or absent values', () => {
    expect(clientIpLiteral('203.0.113.10')).toBeNull();
    expect(clientIpLiteral('127.0.0.1')).toBeNull();
    expect(clientIpLiteral('fe80::1%eth0')).toBeNull();
    expect(clientIpLiteral('2001:db8::1')).toBeNull();
    expect(clientIpLiteral('unknown')).toBeNull();
    expect(clientIpLiteral('  ')).toBeNull();
    expect(clientIpLiteral(null)).toBeNull();
  });
});
