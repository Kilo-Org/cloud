import type { CloudflareContainersInstance } from '@kilocode/worker-utils/sandbox-allocation';
import { SANDBOX_CLASS_CAPACITIES } from '@kilocode/worker-utils/cloud-agent-compute';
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
 * Cloudflare custom instance types allow at most 2 GB disk per GiB of memory, so
 * the code-review class's 4 GiB memory cannot pair with the containment class's
 * 20 GB disk.
 */
export const CODE_REVIEW_CONTAINERS_RESOURCES: ContainerInstanceResources = {
  vcpu: SANDBOX_CLASS_CAPACITIES.SandboxContainersCodeReview.vcpu,
  memoryMib: SANDBOX_CLASS_CAPACITIES.SandboxContainersCodeReview.memoryMiB,
  diskMb: SANDBOX_CLASS_CAPACITIES.SandboxContainersCodeReview.diskMB,
};

export function containerInstanceStartValue(
  instance: ContainerInstanceSize
):
  | Exclude<ContainerInstanceSize, typeof CODE_REVIEW_CONTAINERS_INSTANCE>
  | ContainerInstanceResources {
  return instance === CODE_REVIEW_CONTAINERS_INSTANCE ? CODE_REVIEW_CONTAINERS_RESOURCES : instance;
}
