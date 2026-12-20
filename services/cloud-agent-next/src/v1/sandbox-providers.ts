import {
  getSandboxAllocation,
  type CloudflareContainersInstance,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import type { AgentSandboxProvider } from '../shared/sandbox-provider.js';

/** The clean public vocabulary of the `/v1` API. No internal provider or harness names leak. */
export const V1_PROVIDERS = ['aws-ec2', 'kilo-managed'] as const;
export type V1Provider = (typeof V1_PROVIDERS)[number];

/**
 * Persisted workspaces can still name a retired provider so their records decode and read back.
 * Only active providers may be selected for new placements.
 */
export const STORED_V1_PROVIDERS = ['aws-ec2', 'vercel', 'kilo-managed'] as const;
export type StoredV1Provider = (typeof STORED_V1_PROVIDERS)[number];

export const V1_SIZES = ['small', 'medium', 'large'] as const;
export type V1Size = (typeof V1_SIZES)[number];

export type V1SandboxPersistence = 'durable' | 'ephemeral';
export type V1WorktreeProvider = 'aws' | 'cloudflare-containers';
export type V1AllocationPlacement = { provider: V1Provider; size: V1Size };

type V1ProviderEntry = {
  readonly active: boolean;
  readonly internalProvider: AgentSandboxProvider;
  readonly worktreeProvider: V1WorktreeProvider | null;
  readonly persistence: V1SandboxPersistence;
  readonly allocations: Readonly<Partial<Record<V1Size, SandboxAllocation>>>;
};

type AssertNever<_T extends never> = true;
type ActiveStoredV1Provider = {
  [Provider in StoredV1Provider]: (typeof STORED_V1_PROVIDER_TABLE)[Provider]['active'] extends true
    ? Provider
    : never;
}[StoredV1Provider];
type _ActiveProviderVocabularyDrift = AssertNever<Exclude<V1Provider, ActiveStoredV1Provider>>;
type _StoredProviderVocabularyDrift = AssertNever<Exclude<ActiveStoredV1Provider, V1Provider>>;

/**
 * The one canonical sandbox provider table: each provider lists only the sizes that select a
 * distinct allocation. A size absent here is refused instead of silently sharing another size's
 * allocation, so an accepted size always reads back as itself.
 */
export const STORED_V1_PROVIDER_TABLE = {
  'aws-ec2': {
    active: true,
    internalProvider: 'aws-ec2',
    worktreeProvider: 'aws',
    persistence: 'durable',
    allocations: {
      small: 'aws-ec2-4g',
      medium: 'aws-ec2-8g',
      large: 'aws-ec2-16g',
    },
  },
  vercel: {
    active: false,
    internalProvider: 'vercel',
    worktreeProvider: null,
    persistence: 'ephemeral',
    allocations: {},
  },
  'kilo-managed': {
    active: true,
    internalProvider: 'cloudflare-containers',
    worktreeProvider: 'cloudflare-containers',
    persistence: 'durable',
    allocations: {
      small: 'cloudflare-containers-standard-3',
      large: 'cloudflare-containers-standard-4',
    },
  },
} as const satisfies Readonly<Record<StoredV1Provider, V1ProviderEntry>>;

export const PROVIDER_SIZES: Readonly<
  Record<V1Provider, Readonly<Partial<Record<V1Size, SandboxAllocation>>>>
> = {
  'aws-ec2': STORED_V1_PROVIDER_TABLE['aws-ec2'].allocations,
  'kilo-managed': STORED_V1_PROVIDER_TABLE['kilo-managed'].allocations,
};

const PLACEMENT_BY_ALLOCATION: ReadonlyMap<string, V1AllocationPlacement> = new Map(
  V1_PROVIDERS.flatMap(provider =>
    V1_SIZES.flatMap(size => {
      const allocation = PROVIDER_SIZES[provider][size];
      return allocation === undefined ? [] : [[allocation, { provider, size }] as const];
    })
  )
);

export function isActiveV1Provider(provider: StoredV1Provider): provider is V1Provider {
  return STORED_V1_PROVIDER_TABLE[provider].active;
}

export function internalProviderOf(provider: StoredV1Provider): AgentSandboxProvider {
  return STORED_V1_PROVIDER_TABLE[provider].internalProvider;
}

export function worktreeProviderOf(provider: V1Provider): V1WorktreeProvider {
  return STORED_V1_PROVIDER_TABLE[provider].worktreeProvider;
}

export function activeProviderForWorktreeProvider(provider: string): V1Provider | undefined {
  return V1_PROVIDERS.find(
    candidate => STORED_V1_PROVIDER_TABLE[candidate].worktreeProvider === provider
  );
}

/** A legacy workspace record without a stored provider reads back as durable. */
export function persistenceOf(provider: StoredV1Provider | null | undefined): V1SandboxPersistence {
  return provider == null ? 'durable' : STORED_V1_PROVIDER_TABLE[provider].persistence;
}

/** The public sizes one provider supports, in canonical size order. */
export function providerSizes(provider: V1Provider): V1Size[] {
  return V1_SIZES.filter(size => PROVIDER_SIZES[provider][size] !== undefined);
}

/** The concrete allocation one provider and size select, or null when the size is not offered. */
export function resolveAllocation(
  provider: V1Provider,
  size: V1Size | undefined
): SandboxAllocation | null {
  return PROVIDER_SIZES[provider][size ?? 'small'] ?? null;
}

/** The public provider and size one allocation selects, for a sandbox or environment read. */
export function placementOfAllocation(allocation: string | null): V1AllocationPlacement | null {
  return allocation === null ? null : (PLACEMENT_BY_ALLOCATION.get(allocation) ?? null);
}

/** The public size one allocation selects, for a sandbox read. */
export function sizeOf(allocation: string | null): V1Size | null {
  return placementOfAllocation(allocation)?.size ?? null;
}

/** The Cloudflare Containers allocation for a builder instance from the shared allocation table. */
export function allocationForCloudflareContainersInstance(
  instance: CloudflareContainersInstance
): SandboxAllocation {
  const allocation = getSandboxAllocation({
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: instance,
  });
  if (allocation === undefined) {
    throw new Error(`No sandbox allocation for Cloudflare Containers instance ${instance}`);
  }
  return allocation;
}
