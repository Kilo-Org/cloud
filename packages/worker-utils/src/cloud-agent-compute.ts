export const SANDBOX_USAGE_SKUS = {
  SandboxContainment: 'cloud-agent-standard-2026-07',
  SandboxSmallContainment: 'cloud-agent-small-2026-07',
  SandboxContainersStandard3: 'cloud-agent-containers-standard-3-2026-09',
  SandboxContainersStandard4: 'cloud-agent-containers-standard-4-2026-09',
  SandboxContainersCodeReview: 'cloud-agent-code-review-2026-07',
} as const;

export const CLOUD_AGENT_CONTAINER_CLASSES = {
  'standard-3': 'SandboxContainersStandard3',
  'standard-4': 'SandboxContainersStandard4',
} as const;

type ContainerSkus = {
  [
    Instance in keyof typeof CLOUD_AGENT_CONTAINER_CLASSES
  ]: (typeof SANDBOX_USAGE_SKUS)[(typeof CLOUD_AGENT_CONTAINER_CLASSES)[Instance]];
};

export const CLOUD_AGENT_CONTAINER_SKUS = Object.fromEntries(
  Object.entries(CLOUD_AGENT_CONTAINER_CLASSES).map(([instance, className]) => [
    instance,
    SANDBOX_USAGE_SKUS[className],
  ])
) as ContainerSkus;

const USAGE_SERVICE_ROOT = 'cloud-agent-next';

export function usageServiceForSandboxClass(
  sandboxClassName: keyof typeof SANDBOX_USAGE_SKUS
): string {
  const suffix = sandboxClassName.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  return `${USAGE_SERVICE_ROOT}-${suffix}`;
}

export const CODE_REVIEW_CONTAINERS_BILLING_SERVICE = usageServiceForSandboxClass(
  'SandboxContainersCodeReview'
);
