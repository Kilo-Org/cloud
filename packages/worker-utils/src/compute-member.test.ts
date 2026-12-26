import { describe, expect, it } from 'vitest';
import { computeMemberId, computeMemberMetadata } from './compute-member';
import {
  CLOUD_AGENT_CONTAINER_SKUS,
  CLOUD_AGENT_SERVICE_PREFIX,
  CODE_REVIEW_ORIGIN,
  CODE_REVIEW_SANDBOX_ID_PREFIX,
  billingCapacityForSandboxClass,
  codeReviewBillingStatusSchema,
  containersBillingStatusSchema,
  isCloudAgentContainersService,
  isCloudAgentService,
  sandboxCapacityForService,
  usageServiceForSandboxClass,
  type SandboxClassName,
} from './cloud-agent-compute';

describe('compute member attribution', () => {
  it('uses the user actor even when bot attribution is present', () => {
    expect(computeMemberId({ type: 'user', id: 'oauth/member' }, { billingUserId: 'other' })).toBe(
      'oauth/member'
    );
  });
  it('uses only trusted initiating-member metadata for a bot', () => {
    const actor = { type: 'bot', id: 'reviewer' } as const;
    expect(computeMemberId(actor, computeMemberMetadata(actor, 'oauth/member'))).toBe(
      'oauth/member'
    );
    expect(computeMemberId(actor)).toBeUndefined();
  });
  it('retains the exact supported instance keys', () => {
    expect(CLOUD_AGENT_CONTAINER_SKUS['standard-3']).toBe(
      'cloud-agent-containers-standard-3-2026-09'
    );
    // @ts-expect-error Unknown instance types must not compile.
    expect(CLOUD_AGENT_CONTAINER_SKUS['standard-5']).toBeUndefined();
  });
  it('resolves every sandbox class service to the same capacity as its billing class', () => {
    for (const className of Object.keys({
      SandboxContainment: 1,
      SandboxSmallContainment: 1,
      SandboxContainersStandard3: 1,
      SandboxContainersStandard4: 1,
      SandboxContainersCodeReview: 1,
    }) as SandboxClassName[]) {
      expect(sandboxCapacityForService(usageServiceForSandboxClass(className))).toEqual(
        billingCapacityForSandboxClass(className)
      );
    }
  });
  it('resolves legacy production services and rejects unknown or inherited keys', () => {
    expect(sandboxCapacityForService('gastown')).toEqual({
      vcpu: 4,
      memoryMiB: 12_288,
      diskMB: 20_000,
    });
    expect(sandboxCapacityForService('cloud-agent-next-sandbox')).toEqual(
      sandboxCapacityForService('cloud-agent-next-sandbox-containment')
    );
    expect(sandboxCapacityForService('cloud-agent-next-sandbox-small')).toEqual({
      vcpu: 2,
      memoryMiB: 6_144,
      diskMB: 10_000,
    });
    expect(sandboxCapacityForService('cloud-agent-next-sandbox-code-review')).toEqual(
      sandboxCapacityForService('cloud-agent-next-sandbox-containers-code-review')
    );
    for (const service of ['unknown', 'toString', 'constructor', '__proto__']) {
      expect(sandboxCapacityForService(service)).toBeNull();
    }
  });
  it('pins canonical service and code-review naming constants', () => {
    expect(CLOUD_AGENT_SERVICE_PREFIX).toBe('cloud-agent-next-');
    expect(CODE_REVIEW_ORIGIN).toBe('code-review');
    expect(CODE_REVIEW_SANDBOX_ID_PREFIX).toBe('crv-');
  });
  it('classifies Cloud Agent services by exact name or dash prefix', () => {
    expect(isCloudAgentService('cloud-agent-next')).toBe(true);
    expect(isCloudAgentService('cloud-agent-next-sandbox')).toBe(true);
    expect(isCloudAgentService('cloud-agent-nextother')).toBe(false);
    expect(isCloudAgentService('gastown')).toBe(false);
    expect(isCloudAgentContainersService('cloud-agent-next-sandbox-containers-standard3')).toBe(
      true
    );
    expect(isCloudAgentContainersService('cloud-agent-next-sandbox-containers-')).toBe(true);
    expect(isCloudAgentContainersService('cloud-agent-next-sandbox')).toBe(false);
    expect(isCloudAgentContainersService('gastown')).toBe(false);
  });
});

describe('shared compute billing status contracts', () => {
  it('parses every documented container billing status shape', () => {
    for (const billingMode of ['shadow', 'paid'] as const) {
      expect(containersBillingStatusSchema.parse({ billingMode })).toEqual({ billingMode });
    }
    for (const policy of ['charged', 'exempt', 'shadow'] as const) {
      expect(
        containersBillingStatusSchema.parse({
          billingMode: 'paid',
          policy,
          admitted: true,
        })
      ).toEqual({ billingMode: 'paid', policy, admitted: true });
    }
    expect(() => containersBillingStatusSchema.parse({ billingMode: 'free' })).toThrow();
    expect(() =>
      containersBillingStatusSchema.parse({ billingMode: 'paid', policy: 'free' })
    ).toThrow();
  });

  it('parses every documented code-review billing status shape', () => {
    for (const placement of ['dedicated', 'byoc'] as const) {
      for (const policy of ['charged', 'exempt', 'shadow'] as const) {
        expect(
          codeReviewBillingStatusSchema.parse({
            enabled: policy === 'charged',
            policy,
            admitted: true,
            placement,
          })
        ).toEqual({
          enabled: policy === 'charged',
          policy,
          admitted: true,
          placement,
        });
      }
    }
    expect(codeReviewBillingStatusSchema.parse({ enabled: true })).toEqual({ enabled: true });
    expect(() =>
      codeReviewBillingStatusSchema.parse({ enabled: true, placement: 'somewhere-else' })
    ).toThrow();
  });
});
