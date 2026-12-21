import { sandboxCapacityForService } from '@kilocode/worker-utils/cloud-agent-compute';

const MEBIBYTE_BYTES = 1024 ** 2;
const MEGABYTE_BYTES = 1_000_000;

export type ContainerCapacity = {
  vcpu: number;
  memoryBytes: number;
  diskBytes: number;
};

export function containerCapacityForService(service: string): ContainerCapacity | null {
  const capacity = sandboxCapacityForService(service);
  if (!capacity) return null;
  return {
    vcpu: capacity.vcpu,
    memoryBytes: capacity.memoryMiB * MEBIBYTE_BYTES,
    diskBytes: capacity.diskMB * MEGABYTE_BYTES,
  };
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
