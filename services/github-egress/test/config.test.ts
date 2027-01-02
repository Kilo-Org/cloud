import { readFileSync } from 'node:fs';
import {
  GITHUB_EGRESS_MAX_UPSTREAM_TIMEOUT_MS,
  GITHUB_EGRESS_TIMEOUT_MARGIN_MS,
  GITHUB_EGRESS_TIMEOUT_MS,
} from '@kilocode/github-egress-client/contract';
import { describe, expect, it } from 'vitest';
import {
  ConfigurationError,
  DEFAULT_CALLER_REQUESTS_PER_MINUTE,
  DEFAULT_MAX_IN_FLIGHT_PER_CALLER,
  DEFAULT_ORG_REQUESTS_PER_MINUTE,
  DEFAULT_PORT,
  readConfig,
} from '../src/config';
import { DEFAULT_MAX_REQUEST_BYTES } from '../src/egress';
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
      limits: {
        orgPerMinute: DEFAULT_ORG_REQUESTS_PER_MINUTE,
        callerPerMinute: DEFAULT_CALLER_REQUESTS_PER_MINUTE,
        maxInFlightPerCaller: DEFAULT_MAX_IN_FLIGHT_PER_CALLER,
      },
      connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
      upstreamTimeoutMs: DEFAULT_UPSTREAM_TIMEOUT_MS,
      maxRequestBytes: DEFAULT_MAX_REQUEST_BYTES,
      maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
    });
    expect(DEFAULT_ORG_REQUESTS_PER_MINUTE).toBe(600);
    expect(DEFAULT_CALLER_REQUESTS_PER_MINUTE).toBeGreaterThan(DEFAULT_ORG_REQUESTS_PER_MINUTE);
    expect(DEFAULT_UPSTREAM_TIMEOUT_MS).toBeLessThanOrEqual(GITHUB_EGRESS_MAX_UPSTREAM_TIMEOUT_MS);
    expect(GITHUB_EGRESS_MAX_UPSTREAM_TIMEOUT_MS).toBeLessThan(GITHUB_EGRESS_TIMEOUT_MS);
    expect(
      DEFAULT_CONNECT_TIMEOUT_MS + DEFAULT_UPSTREAM_TIMEOUT_MS + GITHUB_EGRESS_TIMEOUT_MARGIN_MS
    ).toBeLessThanOrEqual(GITHUB_EGRESS_TIMEOUT_MS);
  });

  it('accepts the maximum upstream timeout below the client timeout', () => {
    expect(
      readConfig({
        ...BASE,
        GITHUB_EGRESS_UPSTREAM_TIMEOUT_MS: String(GITHUB_EGRESS_MAX_UPSTREAM_TIMEOUT_MS),
      }).upstreamTimeoutMs
    ).toBe(GITHUB_EGRESS_MAX_UPSTREAM_TIMEOUT_MS);
  });

  it.each(['29001', String(GITHUB_EGRESS_TIMEOUT_MS), '120000'])(
    'refuses GITHUB_EGRESS_UPSTREAM_TIMEOUT_MS=%s at or above the client timeout',
    value => {
      expect(() => readConfig({ ...BASE, GITHUB_EGRESS_UPSTREAM_TIMEOUT_MS: value })).toThrow(
        ConfigurationError
      );
    }
  );

  it('accepts a connect timeout and upstream timeout that leave the response margin', () => {
    const config = readConfig({
      ...BASE,
      GITHUB_EGRESS_CONNECT_TIMEOUT_MS: '20000',
      GITHUB_EGRESS_UPSTREAM_TIMEOUT_MS: String(
        GITHUB_EGRESS_TIMEOUT_MS - GITHUB_EGRESS_TIMEOUT_MARGIN_MS - 20_000
      ),
    });
    expect(config.connectTimeoutMs).toBe(20_000);
    expect(config.upstreamTimeoutMs).toBe(19_000);
  });

  it('refuses connect and upstream timeouts that do not leave room for the client timeout', () => {
    expect(() =>
      readConfig({
        ...BASE,
        GITHUB_EGRESS_CONNECT_TIMEOUT_MS: '20000',
        GITHUB_EGRESS_UPSTREAM_TIMEOUT_MS: '20000',
      })
    ).toThrow(ConfigurationError);
  });

  it('reads every override', () => {
    const config = readConfig({
      ...BASE,
      GITHUB_EGRESS_PORT: '9000',
      GITHUB_EGRESS_ORG_REQUESTS_PER_MINUTE: '10',
      GITHUB_EGRESS_CALLER_REQUESTS_PER_MINUTE: '20',
      GITHUB_EGRESS_MAX_IN_FLIGHT_PER_CALLER: '3',
      GITHUB_EGRESS_CONNECT_TIMEOUT_MS: '2000',
      GITHUB_EGRESS_UPSTREAM_TIMEOUT_MS: '3000',
      GITHUB_EGRESS_MAX_REQUEST_BYTES: '2048',
      GITHUB_EGRESS_MAX_RESPONSE_BYTES: '4096',
    });

    expect(config.port).toBe(9000);
    expect(config.environments).toEqual(['production']);
    expect(config.limits).toEqual({
      orgPerMinute: 10,
      callerPerMinute: 20,
      maxInFlightPerCaller: 3,
    });
    expect(config.connectTimeoutMs).toBe(2000);
    expect(config.upstreamTimeoutMs).toBe(3000);
    expect(config.maxRequestBytes).toBe(2048);
    expect(config.maxResponseBytes).toBe(4096);
  });

  it('keeps the port in the CloudFormation template aligned with DEFAULT_PORT', () => {
    const template = JSON.parse(
      readFileSync(new URL('../deploy/aws/template.egress.json', import.meta.url), 'utf8')
    );
    expect(template.Resources.TargetGroup.Properties.Port).toBe(DEFAULT_PORT);
    expect(
      template.Resources.LaunchTemplate.Properties.LaunchTemplateData.UserData['Fn::Base64'][
        'Fn::Sub'
      ]
    ).toContain(`GITHUB_EGRESS_PORT=${DEFAULT_PORT}\n`);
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
    ['GITHUB_EGRESS_CONNECT_TIMEOUT_MS', '120000'],
    ['GITHUB_EGRESS_MAX_REQUEST_BYTES', '1'],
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
});
