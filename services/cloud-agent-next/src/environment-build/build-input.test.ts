import type { EnvironmentBuildInput } from '@kilocode/cloud-agent-profile';
import { describe, expect, it } from 'vitest';
import { buildInputRecordOf } from './build-input.js';
import type { EnvironmentBuildTarget } from './target.js';

const input: EnvironmentBuildInput = {
  reference: {
    environmentId: '11111111-1111-4111-8111-111111111111',
    owner: { type: 'organization', id: '22222222-2222-4222-8222-222222222222' },
    configurationRevision: 1,
    repository: { platform: 'github', repoFullName: 'acme/widgets' },
  },
  repoFullName: 'acme/widgets',
  commands: ['pnpm install'],
  plainVars: {},
  encryptedSecrets: {},
  sandboxAllocation: null,
  egressMode: 'allowlist',
  egressAllowlist: ['registry.npmjs.org'],
};

describe('buildInputRecordOf', () => {
  it('pins the egress policy for native Containers builds', () => {
    const target: EnvironmentBuildTarget = {
      provider: 'cloudflare-containers',
      instance: 'standard-4',
    };
    expect(buildInputRecordOf(input, target).egressPolicy).toEqual({
      egressMode: 'allowlist',
      egressAllowlist: ['registry.npmjs.org'],
    });
  });

  it('defaults a missing Containers allowlist to an empty list', () => {
    const target: EnvironmentBuildTarget = {
      provider: 'cloudflare-containers',
      instance: 'standard-4',
    };
    expect(buildInputRecordOf({ ...input, egressAllowlist: undefined }, target).egressPolicy).toEqual({
      egressMode: 'allowlist',
      egressAllowlist: [],
    });
  });

  it('pins the egress policy for an AWS build, which enforces it in the customer VPC', () => {
    const target = { provider: 'aws-ec2' } as EnvironmentBuildTarget;
    expect(buildInputRecordOf(input, target).egressPolicy).toEqual({
      egressMode: 'allowlist',
      egressAllowlist: ['registry.npmjs.org'],
    });
  });

  it('omits the policy for a legacy target or an environment without an egress mode', () => {
    const target: EnvironmentBuildTarget = {
      provider: 'cloudflare-containers',
      instance: 'standard-4',
    };
    expect(buildInputRecordOf({ ...input, egressMode: undefined }, target).egressPolicy).toBeUndefined();
    expect(
      buildInputRecordOf(input, {
        provider: 'vercel',
        credentialId: '33333333-3333-4333-8333-333333333333',
        teamId: 'team',
        projectId: 'project',
        runtimeBuildId: 'runtime',
        baseSnapshotId: 'snapshot',
        instance: 'vercel-small',
      }).egressPolicy
    ).toBeUndefined();
  });
});
