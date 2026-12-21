import { describe, expect, it } from '@jest/globals';
import { CODE_REVIEW_CONTAINERS_BILLING_SERVICE } from '@kilocode/worker-utils/cloud-agent-compute';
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

  it('converts the shared capacities with binary memory and decimal disk units', () => {
    expect(containerCapacityForService('gastown')).toEqual({
      vcpu: 4,
      memoryBytes: 12_288 * MEBIBYTE_BYTES,
      diskBytes: 20_000 * MEGABYTE_BYTES,
    });
    expect(containerCapacityForService('cloud-agent-next-sandbox-code-review-containment')).toEqual(
      {
        vcpu: 1,
        memoryBytes: 4_096 * MEBIBYTE_BYTES,
        diskBytes: 20_000 * MEGABYTE_BYTES,
      }
    );
    expect(containerCapacityForService('cloud-agent-next-sandbox-containers-standard3')).toEqual({
      vcpu: 2,
      memoryBytes: 8_192 * MEBIBYTE_BYTES,
      diskBytes: 16_000 * MEGABYTE_BYTES,
    });
    expect(containerCapacityForService('cloud-agent-next-sandbox-containers-standard4')).toEqual({
      vcpu: 4,
      memoryBytes: 12_288 * MEBIBYTE_BYTES,
      diskBytes: 20_000 * MEGABYTE_BYTES,
    });
  });

  it('returns null for unknown and inherited service keys', () => {
    for (const service of ['unknown', 'toString', 'constructor', '__proto__']) {
      expect(containerCapacityForService(service)).toBeNull();
    }
  });
});
