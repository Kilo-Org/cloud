import { CONTAINERS_BILLING_CAPACITIES } from '@kilocode/worker-utils/cloud-agent-compute';
import type { CloudflareContainersInstance } from '@kilocode/worker-utils/sandbox-allocation';
export const CODE_REVIEW_CONTAINERS_INSTANCE = 'code-review' as const;
export type ContainerInstanceSize =
  | CloudflareContainersInstance
  | typeof CODE_REVIEW_CONTAINERS_INSTANCE;

export type ContainerInstanceResources = {
  vcpu: number;
  memoryMib: number;
  diskMb: number;
};

/**
 * The Cloudflare Sandbox code-review class is 1 vCPU / 4 GiB / 8 GB. Cloudflare
 * custom instance types allow at most 2 GB disk per GiB of memory, so 4 GiB
 * cannot pair with the containment class's 20 GB disk.
 */
export const CODE_REVIEW_CONTAINERS_RESOURCES: ContainerInstanceResources = {
  vcpu: CONTAINERS_BILLING_CAPACITIES.SandboxContainersCodeReview.vcpu,
  memoryMib: CONTAINERS_BILLING_CAPACITIES.SandboxContainersCodeReview.memoryMiB,
  diskMb: CONTAINERS_BILLING_CAPACITIES.SandboxContainersCodeReview.diskMB,
};

export function containerInstanceStartValue(
  instance: ContainerInstanceSize
):
  | Exclude<ContainerInstanceSize, typeof CODE_REVIEW_CONTAINERS_INSTANCE>
  | ContainerInstanceResources {
  return instance === CODE_REVIEW_CONTAINERS_INSTANCE ? CODE_REVIEW_CONTAINERS_RESOURCES : instance;
}
