import { z } from 'zod';

/**
 * Shared wire contracts for the container and code-review compute billing
 * status endpoints. Both apps/web and services/cloud-agent-next parse these
 * responses, so the schemas live together to prevent enum drift.
 */
export const containerBillingModeSchema = z.enum(['shadow', 'paid']);
export type ContainerBillingMode = z.infer<typeof containerBillingModeSchema>;

export const computeBillingPolicySchema = z.enum(['charged', 'exempt', 'shadow']);
export type ComputeBillingPolicy = z.infer<typeof computeBillingPolicySchema>;

export const codeReviewBillingPlacementSchema = z.enum(['dedicated', 'byoc']);
export type CodeReviewBillingPlacement = z.infer<typeof codeReviewBillingPlacementSchema>;

/** `GET /internal/containers/billing/:type/:id/:instance` response body. */
export const containersBillingStatusSchema = z.object({
  billingMode: containerBillingModeSchema,
  policy: computeBillingPolicySchema.optional(),
  admitted: z.boolean().optional(),
});
export type ContainersBillingStatus = z.infer<typeof containersBillingStatusSchema>;

/** `GET /internal/code-review/billing/:type/:id` response body. */
export const codeReviewBillingStatusSchema = z.object({
  enabled: z.boolean(),
  policy: computeBillingPolicySchema.optional(),
  admitted: z.boolean().optional(),
  placement: codeReviewBillingPlacementSchema.optional(),
});
export type CodeReviewBillingStatus = z.infer<typeof codeReviewBillingStatusSchema>;

export const SANDBOX_USAGE_SKUS = {
  SandboxContainment: 'cloud-agent-standard-2026-07',
  SandboxSmallContainment: 'cloud-agent-small-2026-07',
  SandboxContainersStandard3: 'cloud-agent-containers-standard-3-2026-09',
  SandboxContainersStandard4: 'cloud-agent-containers-standard-4-2026-09',
  SandboxContainersCodeReview: 'cloud-agent-code-review-2026-07',
} as const;

export type SandboxClassName = keyof typeof SANDBOX_USAGE_SKUS;

export type SandboxCapacity = { vcpu: number; memoryMiB: number; diskMB: number };

export type ContainersBillingClassName =
  | 'SandboxContainersStandard3'
  | 'SandboxContainersStandard4'
  | 'SandboxContainersCodeReview';

export type LegacySandboxClassName = Exclude<SandboxClassName, ContainersBillingClassName>;

// Production values mirror services/cloud-agent-next/wrangler.jsonc.
// Development intentionally uses different named instance types and does not query Analytics.
export const SANDBOX_CAPACITIES: Record<LegacySandboxClassName, SandboxCapacity> = {
  SandboxContainment: { vcpu: 4, memoryMiB: 12_288, diskMB: 20_000 },
  SandboxSmallContainment: { vcpu: 2, memoryMiB: 6_144, diskMB: 20_000 },
};

// One `SandboxContainers` Durable Object serves every instance size, so there is no per-size
// wrangler class; these billing classes carry the instance-keyed metering capacity.
export const CONTAINERS_BILLING_CAPACITIES: Record<ContainersBillingClassName, SandboxCapacity> = {
  SandboxContainersStandard3: { vcpu: 2, memoryMiB: 8_192, diskMB: 16_000 },
  SandboxContainersStandard4: { vcpu: 4, memoryMiB: 12_288, diskMB: 20_000 },
  SandboxContainersCodeReview: { vcpu: 1, memoryMiB: 4_096, diskMB: 8_000 },
};

export const CLOUD_AGENT_SERVICE = 'cloud-agent-next';
export const CLOUD_AGENT_SERVICE_PREFIX = `${CLOUD_AGENT_SERVICE}-`;
export const CLOUD_AGENT_CONTAINERS_SERVICE_PREFIX = `${CLOUD_AGENT_SERVICE}-sandbox-containers-`;

export const CLOUD_AGENT_SANDBOX_SERVICE = `${CLOUD_AGENT_SERVICE}-sandbox`;
export const CLOUD_AGENT_SANDBOX_SMALL_SERVICE = `${CLOUD_AGENT_SERVICE}-sandbox-small`;
export const CLOUD_AGENT_SANDBOX_DIND_SERVICE = `${CLOUD_AGENT_SERVICE}-sandbox-dind`;
export const CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE = `${CLOUD_AGENT_SERVICE}-sandbox-code-review`;
export const CLOUD_AGENT_SANDBOX_CODE_REVIEW_CONTAINMENT_SERVICE = `${CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE}-containment`;

export const CODE_REVIEW_ORIGIN = 'code-review';
export const CODE_REVIEW_SANDBOX_ID_PREFIX = 'crv-';

export function isCloudAgentService(service: string): boolean {
  return service === CLOUD_AGENT_SERVICE || service.startsWith(CLOUD_AGENT_SERVICE_PREFIX);
}

export function isCloudAgentContainersService(service: string): boolean {
  return service.startsWith(CLOUD_AGENT_CONTAINERS_SERVICE_PREFIX);
}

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

export function usageServiceForSandboxClass(sandboxClassName: SandboxClassName): string {
  const suffix = sandboxClassName.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  return `${CLOUD_AGENT_SERVICE}-${suffix}`;
}

export function isContainersBillingClassName(
  sandboxClassName: SandboxClassName
): sandboxClassName is ContainersBillingClassName {
  return Object.hasOwn(CONTAINERS_BILLING_CAPACITIES, sandboxClassName);
}

export function billingCapacityForSandboxClass(
  sandboxClassName: SandboxClassName
): SandboxCapacity {
  if (isContainersBillingClassName(sandboxClassName)) {
    return CONTAINERS_BILLING_CAPACITIES[sandboxClassName];
  }
  return SANDBOX_CAPACITIES[sandboxClassName];
}

export const CODE_REVIEW_CONTAINERS_BILLING_SERVICE = usageServiceForSandboxClass(
  'SandboxContainersCodeReview'
);

const SANDBOX_CLASS_BY_USAGE_SERVICE = new Map<string, SandboxClassName>(
  (Object.keys(SANDBOX_USAGE_SKUS) as SandboxClassName[]).map(className => [
    usageServiceForSandboxClass(className),
    className,
  ])
);

const LEGACY_SMALL_SANDBOX_CAPACITY: SandboxCapacity = {
  vcpu: 2,
  memoryMiB: 6_144,
  diskMB: 10_000,
};

const LEGACY_CODE_REVIEW_CONTAINMENT_CAPACITY: SandboxCapacity = {
  vcpu: 1,
  memoryMiB: 4_096,
  diskMB: 20_000,
};

/**
 * Resolves the metering capacity for any production container usage service name,
 * including legacy sandbox services and the current containers billing classes.
 */
export function sandboxCapacityForService(service: string): SandboxCapacity | null {
  const className = SANDBOX_CLASS_BY_USAGE_SERVICE.get(service);
  if (className !== undefined) return billingCapacityForSandboxClass(className);
  switch (service) {
    case 'gastown':
    case CLOUD_AGENT_SANDBOX_SERVICE:
      return SANDBOX_CAPACITIES.SandboxContainment;
    case CLOUD_AGENT_SANDBOX_SMALL_SERVICE:
    case CLOUD_AGENT_SANDBOX_DIND_SERVICE:
      return LEGACY_SMALL_SANDBOX_CAPACITY;
    case CLOUD_AGENT_SANDBOX_CODE_REVIEW_SERVICE:
      return CONTAINERS_BILLING_CAPACITIES.SandboxContainersCodeReview;
    case CLOUD_AGENT_SANDBOX_CODE_REVIEW_CONTAINMENT_SERVICE:
      return LEGACY_CODE_REVIEW_CONTAINMENT_CAPACITY;
    default:
      return null;
  }
}
