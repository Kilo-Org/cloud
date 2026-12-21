import { CODE_REVIEW_CONTAINERS_BILLING_SERVICE } from '@kilocode/worker-utils/cloud-agent-compute';

const MEBIBYTE_BYTES = 1024 ** 2;
const MEGABYTE_BYTES = 1_000_000;

// Production Cloud Agent values mirror the top-level services/cloud-agent-next/wrangler.jsonc
// entries and SANDBOX_CAPACITIES in services/cloud-agent-next/src/container-usage-context.ts.
// Development intentionally uses different named instance types and does not query Analytics.
// Keep all three in sync manually when adding or resizing a container class.

export type ContainerCapacity = {
  vcpu: number;
  memoryBytes: number;
  diskBytes: number;
};

export function containerCapacityForService(service: string): ContainerCapacity | null {
  switch (service) {
    case 'gastown':
    case 'cloud-agent-next-sandbox':
    case 'cloud-agent-next-sandbox-containment':
      return {
        vcpu: 4,
        memoryBytes: 12_288 * MEBIBYTE_BYTES,
        diskBytes: 20_000 * MEGABYTE_BYTES,
      };
    case 'cloud-agent-next-sandbox-small':
    case 'cloud-agent-next-sandbox-dind':
      return { vcpu: 2, memoryBytes: 6_144 * MEBIBYTE_BYTES, diskBytes: 10_000 * MEGABYTE_BYTES };
    case 'cloud-agent-next-sandbox-small-containment':
      return { vcpu: 2, memoryBytes: 6_144 * MEBIBYTE_BYTES, diskBytes: 20_000 * MEGABYTE_BYTES };
    case 'cloud-agent-next-sandbox-code-review':
      return { vcpu: 1, memoryBytes: 4_096 * MEBIBYTE_BYTES, diskBytes: 8_000 * MEGABYTE_BYTES };
    case 'cloud-agent-next-sandbox-code-review-containment':
      return { vcpu: 1, memoryBytes: 4_096 * MEBIBYTE_BYTES, diskBytes: 20_000 * MEGABYTE_BYTES };
    case 'cloud-agent-next-sandbox-containers-standard3':
      return { vcpu: 2, memoryBytes: 8_192 * MEBIBYTE_BYTES, diskBytes: 16_000 * MEGABYTE_BYTES };
    case 'cloud-agent-next-sandbox-containers-standard4':
      return { vcpu: 4, memoryBytes: 12_288 * MEBIBYTE_BYTES, diskBytes: 20_000 * MEGABYTE_BYTES };
    case CODE_REVIEW_CONTAINERS_BILLING_SERVICE:
      return { vcpu: 1, memoryBytes: 4_096 * MEBIBYTE_BYTES, diskBytes: 8_000 * MEGABYTE_BYTES };
    default:
      return null;
  }
}

export function formatContainerCapacity(capacity: { vcpu: number; memoryBytes: number }): string {
  return `${capacity.vcpu} vCPU / ${capacity.memoryBytes / 1024 ** 3} GiB`;
}

export function sharedContainerCapacity(services: Set<string>): ContainerCapacity | null {
  let shared: ContainerCapacity | null = null;
  for (const service of services) {
    const capacity = containerCapacityForService(service);
    if (!capacity) return null;
    if (
      shared &&
      (shared.vcpu !== capacity.vcpu ||
        shared.memoryBytes !== capacity.memoryBytes ||
        shared.diskBytes !== capacity.diskBytes)
    ) {
      return null;
    }
    shared = capacity;
  }
  return shared;
}
