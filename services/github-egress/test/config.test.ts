import { describe, expect, it } from 'vitest';
import {
  ConfigurationError,
  DEFAULT_CALLER_REQUESTS_PER_MINUTE,
  DEFAULT_MAX_IN_FLIGHT_PER_CALLER,
  DEFAULT_ORG_REQUESTS_PER_MINUTE,
  DEFAULT_PORT,
  readConfig,
} from '../src/config';
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
} from '../src/upstream';

const BASE = { GITHUB_EGRESS_PUBLIC_URL: 'https://egress.example.com' };

describe('readConfig', () => {
  it('uses the documented defaults', () => {
    const config = readConfig({ ...BASE });

    expect(config).toEqual({
      port: DEFAULT_PORT,
      publicUrl: 'https://egress.example.com',
      environments: ['production'],
      stsAdditionalIssuers: [],
      limits: {
        orgPerMinute: DEFAULT_ORG_REQUESTS_PER_MINUTE,
        callerPerMinute: DEFAULT_CALLER_REQUESTS_PER_MINUTE,
        maxInFlightPerCaller: DEFAULT_MAX_IN_FLIGHT_PER_CALLER,
      },
      connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
      upstreamTimeoutMs: DEFAULT_UPSTREAM_TIMEOUT_MS,
      maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
    });
    expect(DEFAULT_ORG_REQUESTS_PER_MINUTE).toBe(600);
    expect(DEFAULT_CALLER_REQUESTS_PER_MINUTE).toBeGreaterThan(DEFAULT_ORG_REQUESTS_PER_MINUTE);
  });

  it('reads the secondary STS issuer and refuses one beside no primary', () => {
    expect(
      readConfig({ ...BASE, STS_ISSUER_SECONDARY: 'https://sts.kilo-sts.dev' }).stsAdditionalIssuers
    ).toEqual(['https://sts.kilo-sts.dev']);
    expect(() => readConfig({ ...BASE, STS_ISSUER_SECONDARY: 'https://sts.kiloapps.io' })).toThrow(
      /STS_ISSUER_SECONDARY/
    );
  });

  it('reads every override', () => {
    const config = readConfig({
      ...BASE,
      GITHUB_EGRESS_PORT: '9000',
      GITHUB_EGRESS_STS_ENVIRONMENTS: 'production, production',
      GITHUB_EGRESS_ORG_REQUESTS_PER_MINUTE: '10',
      GITHUB_EGRESS_CALLER_REQUESTS_PER_MINUTE: '20',
      GITHUB_EGRESS_MAX_IN_FLIGHT_PER_CALLER: '3',
      GITHUB_EGRESS_CONNECT_TIMEOUT_MS: '2000',
      GITHUB_EGRESS_UPSTREAM_TIMEOUT_MS: '3000',
      GITHUB_EGRESS_MAX_RESPONSE_BYTES: '4096',
    });

    expect(config.port).toBe(9000);
    expect(config.environments).toEqual(['production']);
    expect(config.stsAdditionalIssuers).toEqual([]);
    expect(config.limits).toEqual({
      orgPerMinute: 10,
      callerPerMinute: 20,
      maxInFlightPerCaller: 3,
    });
    expect(config.connectTimeoutMs).toBe(2000);
    expect(config.upstreamTimeoutMs).toBe(3000);
    expect(config.maxResponseBytes).toBe(4096);
  });

  it('normalizes a trailing slash on the public URL', () => {
    expect(
      readConfig({ ...BASE, GITHUB_EGRESS_PUBLIC_URL: 'https://egress.example.com/' }).publicUrl
    ).toBe('https://egress.example.com');
  });

  it('requires the public URL', () => {
    expect(() => readConfig({})).toThrow(ConfigurationError);
    expect(() => readConfig({})).toThrow(/GITHUB_EGRESS_PUBLIC_URL/);
  });

  it.each([
    ['GITHUB_EGRESS_PORT', 'not-a-number'],
    ['GITHUB_EGRESS_PORT', '70000'],
    ['GITHUB_EGRESS_ORG_REQUESTS_PER_MINUTE', '0'],
    ['GITHUB_EGRESS_MAX_IN_FLIGHT_PER_CALLER', '-1'],
    ['GITHUB_EGRESS_MAX_RESPONSE_BYTES', '1'],
  ])('refuses the invalid %s=%s', (name, value) => {
    expect(() => readConfig({ ...BASE, [name]: value })).toThrow(ConfigurationError);
  });

  it.each([
    { org: '10', caller: '10' },
    { org: '20', caller: '10' },
  ])('refuses a caller limit that is not above the organization limit', values => {
    expect(() =>
      readConfig({
        ...BASE,
        GITHUB_EGRESS_ORG_REQUESTS_PER_MINUTE: values.org,
        GITHUB_EGRESS_CALLER_REQUESTS_PER_MINUTE: values.caller,
      })
    ).toThrow(/GITHUB_EGRESS_CALLER_REQUESTS_PER_MINUTE/);
  });

  it.each(['development', 'staging', 'staging,production', 'production,development'])(
    'refuses the STS environment list %s',
    value => {
      expect(() => readConfig({ ...BASE, GITHUB_EGRESS_STS_ENVIRONMENTS: value })).toThrow(
        /GITHUB_EGRESS_STS_ENVIRONMENTS/
      );
    }
  );
});
