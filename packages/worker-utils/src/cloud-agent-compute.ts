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

export type SandboxCapacity = { vcpu: number; memoryMiB: number; diskMB: number };

export type SandboxClassName = keyof typeof SANDBOX_USAGE_SKUS;

// Production values mirror this service's top-level wrangler.jsonc entries.
// Development intentionally uses different named instance types and does not query Analytics.
export const SANDBOX_CLASS_CAPACITIES: Record<SandboxClassName, SandboxCapacity> = {
  SandboxContainment: { vcpu: 4, memoryMiB: 12_288, diskMB: 20_000 },
  SandboxSmallContainment: { vcpu: 2, memoryMiB: 6_144, diskMB: 20_000 },
  SandboxContainersStandard3: { vcpu: 2, memoryMiB: 8_192, diskMB: 16_000 },
  SandboxContainersStandard4: { vcpu: 4, memoryMiB: 12_288, diskMB: 20_000 },
  SandboxContainersCodeReview: { vcpu: 1, memoryMiB: 4_096, diskMB: 8_000 },
};

const USAGE_SERVICE_ROOT = 'cloud-agent-next';

export function usageServiceForSandboxClass(sandboxClassName: SandboxClassName): string {
  const suffix = sandboxClassName.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  return `${USAGE_SERVICE_ROOT}-${suffix}`;
}

export const CODE_REVIEW_CONTAINERS_BILLING_SERVICE = usageServiceForSandboxClass(
  'SandboxContainersCodeReview'
);

const SANDBOX_CLASS_BY_USAGE_SERVICE: Record<string, SandboxClassName> = Object.fromEntries(
  (Object.keys(SANDBOX_USAGE_SKUS) as SandboxClassName[]).map(className => [
    usageServiceForSandboxClass(className),
    className,
  ])
);

// Legacy analytics service identifiers retain their historical disk sizes.
const LEGACY_SERVICE_CAPACITY_RULES: Record<
  string,
  { className: SandboxClassName; diskMB?: number }
> = {
  gastown: { className: 'SandboxContainment' },
  'cloud-agent-next-sandbox': { className: 'SandboxContainment' },
  'cloud-agent-next-sandbox-small': { className: 'SandboxSmallContainment', diskMB: 10_000 },
  'cloud-agent-next-sandbox-dind': { className: 'SandboxSmallContainment', diskMB: 10_000 },
  'cloud-agent-next-sandbox-code-review': { className: 'SandboxContainersCodeReview' },
  'cloud-agent-next-sandbox-code-review-containment': {
    className: 'SandboxContainersCodeReview',
    diskMB: 20_000,
  },
};

export function sandboxCapacityForService(service: string): SandboxCapacity | null {
  let className = Object.hasOwn(SANDBOX_CLASS_BY_USAGE_SERVICE, service)
    ? SANDBOX_CLASS_BY_USAGE_SERVICE[service]
    : undefined;
  let diskMB: number | undefined;
  if (className === undefined && Object.hasOwn(LEGACY_SERVICE_CAPACITY_RULES, service)) {
    const rule = LEGACY_SERVICE_CAPACITY_RULES[service];
    className = rule.className;
    diskMB = rule.diskMB;
  }
  if (className === undefined) return null;
  const capacity = SANDBOX_CLASS_CAPACITIES[className];
  return diskMB === undefined ? capacity : { ...capacity, diskMB };
}
