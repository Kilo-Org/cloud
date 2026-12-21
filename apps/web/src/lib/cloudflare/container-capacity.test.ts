import { describe, expect, it } from '@jest/globals';
import {
  CODE_REVIEW_CONTAINERS_BILLING_SERVICE,
  SANDBOX_CLASS_CAPACITIES,
  SANDBOX_USAGE_SKUS,
  usageServiceForSandboxClass,
} from '@kilocode/worker-utils/cloud-agent-compute';
import { containerCapacityForService } from './container-capacity';

const MEBIBYTE_BYTES = 1024 ** 2;
const MEGABYTE_BYTES = 1_000_000;
const CODE_REVIEW_CAPACITY = {
  vcpu: 1,
  memoryBytes: 4_096 * MEBIBYTE_BYTES,
  diskBytes: 8_000 * MEGABYTE_BYTES,
};

describe('containerCapacityForService', () => {
  it('resolves the shared code-review containers service identifier to its capacity', () => {
    expect(CODE_REVIEW_CONTAINERS_BILLING_SERVICE).toBe(
      'cloud-agent-next-sandbox-containers-code-review'
    );
    expect(containerCapacityForService('cloud-agent-next-sandbox-containers-code-review')).toEqual(
      CODE_REVIEW_CAPACITY
    );
  });

  it('keeps the legacy code-review analytics service capacity unchanged', () => {
    expect(containerCapacityForService('cloud-agent-next-sandbox-code-review')).toEqual(
      CODE_REVIEW_CAPACITY
    );
  });

  it('derives every sandbox class service capacity from the shared canonical table', () => {
    for (const className of Object.keys(SANDBOX_USAGE_SKUS) as Array<
      keyof typeof SANDBOX_USAGE_SKUS
    >) {
      const canonical = SANDBOX_CLASS_CAPACITIES[className];
      expect(containerCapacityForService(usageServiceForSandboxClass(className))).toEqual({
        vcpu: canonical.vcpu,
        memoryBytes: canonical.memoryMiB * MEBIBYTE_BYTES,
        diskBytes: canonical.diskMB * MEGABYTE_BYTES,
      });
    }
  });

  it('preserves legacy analytics aliases and rejects unknown or prototype keys', () => {
    expect(containerCapacityForService('gastown')).toEqual(
      containerCapacityForService('cloud-agent-next-sandbox-containment')
    );
    expect(containerCapacityForService('cloud-agent-next-sandbox-small')).toEqual({
      vcpu: 2,
      memoryBytes: 6_144 * MEBIBYTE_BYTES,
      diskBytes: 10_000 * MEGABYTE_BYTES,
    });
    expect(containerCapacityForService('cloud-agent-next-sandbox-dind')).toEqual(
      containerCapacityForService('cloud-agent-next-sandbox-small')
    );
    expect(containerCapacityForService('cloud-agent-next-sandbox-code-review-containment')).toEqual(
      {
        vcpu: 1,
        memoryBytes: 4_096 * MEBIBYTE_BYTES,
        diskBytes: 20_000 * MEGABYTE_BYTES,
      }
    );
    for (const service of ['unknown', 'constructor', 'toString', '__proto__']) {
      expect(containerCapacityForService(service)).toBeNull();
    }
  });
});
