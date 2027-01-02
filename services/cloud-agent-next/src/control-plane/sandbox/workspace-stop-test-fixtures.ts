import { initialAllocationState, type AllocationState } from './allocation.js';

const NOW = 1_000_000;
const ALLOCATION_ID = 'alloc-1';
const CONNECTION_ID = 'conn-1';
const PROVIDER_REF = 'provider-ref-1';

export function connectedAllocationState(
  overrides: Partial<AllocationState> = {}
): AllocationState {
  return {
    ...initialAllocationState(),
    kind: 'connected',
    allocationId: ALLOCATION_ID,
    connectionId: CONNECTION_ID,
    providerRef: PROVIDER_REF,
    wrapperId: 'wrapper-1',
    lastFrameAt: NOW - 1_000,
    lastActivityAt: NOW - 1_000,
    ...overrides,
  };
}

export function workspaceSpecInput(factoryGrantId?: string) {
  return {
    mode: 'blank' as const,
    directory: '/workspace',
    owner: { userId: 'user-1', orgId: null },
    ...(factoryGrantId === undefined ? {} : { factoryGrantId }),
    provider: 'kilo-managed' as const,
    providerBinding: null,
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user' as const, id: 'user-1' },
    placement: {},
    repositories: [],
    environment: null,
    environmentSetupCommandCount: 0,
    environmentId: null,
    profileId: null,
    label: null,
    idleTimeoutMs: null,
  };
}
