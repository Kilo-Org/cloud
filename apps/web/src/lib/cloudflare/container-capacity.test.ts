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
});
