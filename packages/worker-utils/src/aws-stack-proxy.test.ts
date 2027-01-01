import { describe, expect, it } from 'vitest';
import {
  AWS_STACK_PROXY_EGRESS_DIAGNOSTICS_MIN_PROTOCOL_VERSION,
  AWS_STACK_PROXY_GIT_SIGN_MIN_PROTOCOL_VERSION,
  AWS_STACK_PROXY_LINK_ROUTE_PATH,
  AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BASE64_CHARS,
  AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES,
  AWS_STACK_PROXY_PROTOCOL_VERSION,
  AWS_STACK_PROXY_RELEASE_HEALTH_AUDIENCE,
  AWS_STACK_PROXY_RELEASE_HEALTH_PATH,
  awsStackProxyGitSignUrl,
  awsStackProxyLinkPath,
  awsStackProxyMessageSchema,
  awsStackProxyReleaseHealthRequestSchema,
  awsStackProxyStackSchema,
  awsStackProxySupportsGitSigning,
  awsStackProxyWorkerMessageSchema,
} from './aws-stack-proxy.js';
import { isNetworkSecretAlias } from './network-secret-substitution.js';

const ids = {
  id: '11111111-1111-4111-8111-111111111111',
  sandboxId: 'sbx_test',
  allocationId: '22222222-2222-4222-8222-222222222222',
};
const commit = { base64: Buffer.from('tree commit').toString('base64') };

describe('AWS stack proxy stack identity', () => {
  const installation = ids.id;

  it('accepts only a supported region and a twelve-digit account', () => {
    expect(
      awsStackProxyStackSchema.safeParse({ region: 'us-east-1', accountId: '123456789012' }).success
    ).toBe(true);
    for (const value of [
      { region: 'us-west-2', accountId: '123456789012' },
      { region: 'us-east-1', accountId: '12345' },
      { region: 'us-east-1', accountId: '123456789012', extra: true },
    ])
      expect(awsStackProxyStackSchema.safeParse(value).success).toBe(false);
  });

  it('derives the release-health request from the canonical stack identity', () => {
    const valid = { installation, account: '123456789012', region: 'us-east-1' };
    expect(awsStackProxyReleaseHealthRequestSchema.parse(valid)).toEqual(valid);
    for (const value of [
      { ...valid, installation: 'not-a-uuid' },
      { ...valid, account: '12345' },
      { ...valid, region: 'us-west-2' },
      { installation, account: valid.account },
    ])
      expect(awsStackProxyReleaseHealthRequestSchema.safeParse(value).success).toBe(false);
  });
});

describe('AWS stack proxy routes', () => {
  const installation = '11111111-1111-4111-8111-111111111111';

  it('publishes the release-health and link route contracts from one module', () => {
    expect(AWS_STACK_PROXY_RELEASE_HEALTH_PATH).toBe('/internal/aws-stack-proxy/health');
    expect(AWS_STACK_PROXY_RELEASE_HEALTH_AUDIENCE).toBe('byoc-proxy-health');
    expect(awsStackProxyLinkPath(installation)).toBe(`/aws-stack-proxy/${installation}/link`);
    expect(AWS_STACK_PROXY_LINK_ROUTE_PATH).toBe(awsStackProxyLinkPath(':installationId'));
    expect(AWS_STACK_PROXY_LINK_ROUTE_PATH).toBe('/aws-stack-proxy/:installationId/link');
  });
});

describe('AWS stack proxy network secret message', () => {
  const message = (credential: string) => ({
    type: 'secret',
    id: ids.id,
    sandboxId: ids.sandboxId,
    allocationId: ids.allocationId,
    credential,
    method: 'GET',
    url: 'https://api.example.com/',
  });
  const alias = (namespace: string) => `kcp1.${namespace}.secret.${'a'.repeat(64)}`;

  it('accepts the long namespaces substitution accepts', () => {
    const credential = alias('n'.repeat(300));
    expect(isNetworkSecretAlias(credential)).toBe(true);
    expect(awsStackProxyMessageSchema.safeParse(message(credential)).success).toBe(true);
  });

  it('rejects malformed aliases wherever substitution does', () => {
    for (const credential of [
      alias(''),
      `kcp1.${'n'.repeat(300)}.token.${'a'.repeat(64)}`,
      `kcp1.${'n'.repeat(300)}.secret.${'g'.repeat(64)}`,
      `kcp1.ns.secret.${'a'.repeat(64)}.extra`,
    ]) {
      expect(isNetworkSecretAlias(credential)).toBe(false);
      expect(awsStackProxyMessageSchema.safeParse(message(credential)).success).toBe(false);
    }
  });
});

describe('AWS stack proxy signing protocol', () => {
  it('answers git_sign only at the signing protocol version or later', () => {
    expect(AWS_STACK_PROXY_PROTOCOL_VERSION).toBeGreaterThanOrEqual(
      AWS_STACK_PROXY_GIT_SIGN_MIN_PROTOCOL_VERSION
    );
    expect(AWS_STACK_PROXY_PROTOCOL_VERSION).toBeGreaterThanOrEqual(
      AWS_STACK_PROXY_EGRESS_DIAGNOSTICS_MIN_PROTOCOL_VERSION
    );
    expect(awsStackProxySupportsGitSigning(AWS_STACK_PROXY_GIT_SIGN_MIN_PROTOCOL_VERSION)).toBe(
      true
    );
    expect(awsStackProxySupportsGitSigning(AWS_STACK_PROXY_GIT_SIGN_MIN_PROTOCOL_VERSION - 1)).toBe(
      false
    );
  });

  it('names the sandbox-facing endpoint on the proxy VM port', () => {
    expect(awsStackProxyGitSignUrl()).toBe('http://10.84.0.10:3129/git-sign');
  });

  it('validates sandbox ids through the canonical rule', () => {
    const message = (sandboxId: string) => ({
      type: 'git_sign',
      ...ids,
      sandboxId,
      handle: 'header.payload.signature',
      commit,
    });
    for (const sandboxId of ['sbx_test', 'sbx-test:1.2', 'sbx.test'])
      expect(awsStackProxyMessageSchema.safeParse(message(sandboxId)).success).toBe(true);
    for (const sandboxId of ['.', '..', 'a b', ''])
      expect(awsStackProxyMessageSchema.safeParse(message(sandboxId)).success).toBe(false);
  });

  it('accepts one bounded commit and its runtime handle', () => {
    expect(
      awsStackProxyMessageSchema.safeParse({
        type: 'git_sign',
        ...ids,
        handle: 'header.payload.signature',
        commit,
      }).success
    ).toBe(true);
    expect(
      awsStackProxyMessageSchema.safeParse({
        type: 'git_sign',
        ...ids,
        handle: 'header.payload.signature',
        commit: { base64: 'a'.repeat(AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BASE64_CHARS) },
      }).success
    ).toBe(true);
    expect(
      awsStackProxyMessageSchema.safeParse({
        type: 'git_sign',
        ...ids,
        handle: 'header.payload.signature',
        commit: { base64: 'a'.repeat(AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BASE64_CHARS + 1) },
      }).success
    ).toBe(false);
    expect(
      awsStackProxyMessageSchema.safeParse({
        type: 'git_sign',
        ...ids,
        handle: 'header\r\ninjected',
        commit,
      }).success
    ).toBe(false);
    expect(
      awsStackProxyMessageSchema.safeParse({ type: 'git_sign', ...ids, handle: 'h', commit: {} })
        .success
    ).toBe(false);
    // The bound is one mebibyte of raw bytes plus base64 overhead, never more.
    expect(AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES).toBe(1_048_576);
  });

  it('accepts only the signature or a fixed refusal status in the reply', () => {
    expect(
      awsStackProxyWorkerMessageSchema.safeParse({
        type: 'git_sign_result',
        id: ids.id,
        result: { kind: 'signed', signature: '-----BEGIN SSH SIGNATURE-----\narmor\n' },
      }).success
    ).toBe(true);
    expect(
      awsStackProxyWorkerMessageSchema.safeParse({
        type: 'git_sign_result',
        id: ids.id,
        result: { kind: 'deny', status: 429 },
      }).success
    ).toBe(true);
    expect(
      awsStackProxyWorkerMessageSchema.safeParse({
        type: 'git_sign_result',
        id: ids.id,
        result: { kind: 'deny', status: 500 },
      }).success
    ).toBe(false);
    expect(
      awsStackProxyWorkerMessageSchema.safeParse({
        type: 'git_sign_result',
        id: ids.id,
        result: { kind: 'signed', signature: 'a'.repeat(16_385) },
      }).success
    ).toBe(false);
  });

  it('accepts only bounded egress failure diagnostics', () => {
    const diagnostics = {
      intervalMs: 60_000,
      endedAt: '2026-01-01T00:00:00.000Z',
      counts: [
        {
          reason: 'listener_max_connections',
          destinationBucket: 'unknown',
          protocol: 'https',
          count: 1,
        },
      ],
    };
    expect(
      awsStackProxyMessageSchema.safeParse({ type: 'egress_diagnostics', diagnostics }).success
    ).toBe(true);
    for (const reason of ['grant_connection_limit', 'audit_failed']) {
      expect(
        awsStackProxyMessageSchema.safeParse({
          type: 'egress_diagnostics',
          diagnostics: {
            ...diagnostics,
            counts: [{ ...diagnostics.counts[0], reason }],
          },
        }).success
      ).toBe(true);
    }
    const invalid = [
      {
        ...diagnostics,
        counts: [{ ...diagnostics.counts[0], reason: 'payload' }],
      },
      {
        ...diagnostics,
        counts: [{ ...diagnostics.counts[0], destinationBucket: 'example.com' }],
      },
      {
        ...diagnostics,
        counts: [{ ...diagnostics.counts[0], protocol: 'tcp' }],
      },
      {
        ...diagnostics,
        counts: [{ ...diagnostics.counts[0], count: 0 }],
      },
      {
        ...diagnostics,
        counts: Array.from({ length: 65 }, () => diagnostics.counts[0]),
      },
      { ...diagnostics, intervalMs: 0 },
      { ...diagnostics, endedAt: '2026-01-01T00:00:00.000000Z' },
      { ...diagnostics, endedAt: '2026-01-01T00:00:00Z' },
      { ...diagnostics, endedAt: '2026-13-01T00:00:00.000Z' },
      { ...diagnostics, hostname: 'example.com' },
    ];
    for (const value of invalid)
      expect(
        awsStackProxyMessageSchema.safeParse({ type: 'egress_diagnostics', diagnostics: value })
          .success
      ).toBe(false);
  });
});
