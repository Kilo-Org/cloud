import type { SandboxAllocation } from '@kilocode/worker-utils/sandbox-allocation';
import type { AgentSandboxProvider } from './shared/sandbox-provider.js';

/** The clean public size vocabulary of the `/v1` API. */
export const SANDBOX_SIZES = ['small', 'medium', 'large'] as const;
export type V1Size = (typeof SANDBOX_SIZES)[number];

/**
 * The one source for sandbox idle-timeout bounds and default, in seconds. Request validation,
 * options discovery and the workspace spec's millisecond bounds all derive from it.
 */
export const SANDBOX_IDLE_TIMEOUT_SECONDS = { min: 60, max: 1800, default: 600 } as const;

type CatalogEntry = {
  /** Retired providers still decode from stored rows, but start no new compute. */
  retired: boolean;
  internalProvider: AgentSandboxProvider;
  worktreeProvider: 'aws' | 'cloudflare-containers' | 'vercel';
  allocations: Readonly<Partial<Record<V1Size, SandboxAllocation>>>;
};

/**
 * The one sandbox provider catalog. Public provider/size vocabularies, stored workspace decoding,
 * allocation mappings, internal provider routing and worktree location names all derive from it,
 * so a provider or size change cannot drift one copy from another.
 */
export const SANDBOX_PROVIDER_CATALOG = {
  'aws-ec2': {
    retired: false,
    internalProvider: 'aws-ec2',
    worktreeProvider: 'aws',
    allocations: {
      small: 'aws-ec2-4g',
      medium: 'aws-ec2-8g',
      large: 'aws-ec2-16g',
    },
  },
  // Legacy decode only: Vercel compute is retired and starts nothing.
  vercel: {
    retired: true,
    internalProvider: 'vercel',
    worktreeProvider: 'vercel',
    allocations: {},
  },
  'kilo-managed': {
    retired: false,
    internalProvider: 'cloudflare-containers',
    worktreeProvider: 'cloudflare-containers',
    allocations: {
      small: 'cloudflare-containers-standard-3',
      large: 'cloudflare-containers-standard-4',
    },
  },
} as const satisfies Record<string, CatalogEntry>;

export type StoredSandboxProvider = keyof typeof SANDBOX_PROVIDER_CATALOG;
export type V1Provider = {
  [
    Provider in StoredSandboxProvider
  ]: (typeof SANDBOX_PROVIDER_CATALOG)[Provider]['retired'] extends true ? never : Provider;
}[StoredSandboxProvider];

export const STORED_SANDBOX_PROVIDERS = Object.keys(
  SANDBOX_PROVIDER_CATALOG
) as unknown as readonly [StoredSandboxProvider, ...StoredSandboxProvider[]];

export const PUBLIC_SANDBOX_PROVIDERS = Object.keys(SANDBOX_PROVIDER_CATALOG).filter(
  provider => !SANDBOX_PROVIDER_CATALOG[provider as StoredSandboxProvider].retired
) as unknown as readonly [V1Provider, ...V1Provider[]];

/**
 * The one provider table: each provider lists only the sizes that select a distinct allocation.
 * A size absent here is refused instead of silently sharing another size's allocation, so an
 * accepted size always reads back as itself.
 */
export const PROVIDER_SIZES: Readonly<
  Record<V1Provider, Readonly<Partial<Record<V1Size, SandboxAllocation>>>>
> = Object.fromEntries(
  PUBLIC_SANDBOX_PROVIDERS.map(provider => [
    provider,
    SANDBOX_PROVIDER_CATALOG[provider].allocations,
  ])
) as Readonly<Record<V1Provider, Readonly<Partial<Record<V1Size, SandboxAllocation>>>>>;

export type AllocationPlacement = { provider: V1Provider; size: V1Size };

const PLACEMENT_BY_ALLOCATION: ReadonlyMap<string, AllocationPlacement> = new Map(
  PUBLIC_SANDBOX_PROVIDERS.flatMap(provider =>
    sizesForProvider(provider).flatMap(size => {
      const allocation = PROVIDER_SIZES[provider][size];
      return allocation === undefined ? [] : [[allocation, { provider, size }] as const];
    })
  )
);

export function sizesForProvider(provider: V1Provider): V1Size[] {
  return Object.keys(PROVIDER_SIZES[provider]) as V1Size[];
}

export function allocationForProviderSize(
  provider: V1Provider,
  size: V1Size | undefined
): SandboxAllocation | null {
  return PROVIDER_SIZES[provider][size ?? 'small'] ?? null;
}

/** The public provider and size one advertised allocation selects. */
export function placementOfAllocation(allocation: string | null): AllocationPlacement | null {
  return allocation === null ? null : (PLACEMENT_BY_ALLOCATION.get(allocation) ?? null);
}

/** The public size one allocation selects, for a sandbox read. */
export function sizeOf(allocation: string | null): V1Size | null {
  return placementOfAllocation(allocation)?.size ?? null;
}

/** The internal provider a stored public provider maps to. */
export function internalProviderOf(provider: 'aws-ec2'): 'aws-ec2';
export function internalProviderOf(provider: 'kilo-managed'): 'cloudflare-containers';
export function internalProviderOf(provider: 'vercel'): 'vercel';
export function internalProviderOf(provider: V1Provider): 'aws-ec2' | 'cloudflare-containers';
export function internalProviderOf(provider: StoredSandboxProvider): AgentSandboxProvider;
export function internalProviderOf(provider: StoredSandboxProvider): AgentSandboxProvider {
  return SANDBOX_PROVIDER_CATALOG[provider].internalProvider;
}

/** The worktree location provider a stored public provider maps to. */
export function worktreeProviderOf(provider: 'aws-ec2'): 'aws';
export function worktreeProviderOf(provider: 'kilo-managed'): 'cloudflare-containers';
export function worktreeProviderOf(provider: 'vercel'): 'vercel';
export function worktreeProviderOf(provider: V1Provider): 'aws' | 'cloudflare-containers';
export function worktreeProviderOf(
  provider: StoredSandboxProvider
): 'aws' | 'cloudflare-containers' | 'vercel';
export function worktreeProviderOf(
  provider: StoredSandboxProvider
): 'aws' | 'cloudflare-containers' | 'vercel' {
  return SANDBOX_PROVIDER_CATALOG[provider].worktreeProvider;
}

/** The public provider a stored worktree location names, if it is still offered. */
export function publicProviderForWorktreeProvider(
  worktreeProvider: string
): V1Provider | undefined {
  return PUBLIC_SANDBOX_PROVIDERS.find(
    provider => SANDBOX_PROVIDER_CATALOG[provider].worktreeProvider === worktreeProvider
  );
}

export type WorktreeLocationProvider = 'cloudflare' | 'cloudflare-containers' | 'vercel' | 'aws';

/** The location provider recorded for one internal sandbox provider. */
export function worktreeLocationProvider(provider: AgentSandboxProvider): WorktreeLocationProvider {
  for (const entry of Object.values(SANDBOX_PROVIDER_CATALOG)) {
    if (entry.internalProvider === provider) return entry.worktreeProvider;
  }
  if (provider === 'cloudflare') return 'cloudflare';
  throw new Error(`No worktree location provider for ${provider}`);
}
