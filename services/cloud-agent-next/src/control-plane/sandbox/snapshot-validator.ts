import { byocVercelOwnerSchema, byocVercelOwnerFields } from '../../byoc/vercel-owner.js';
import { z } from 'zod';
import {
  decodeVercelProviderRef,
  vercelProviderLocatorSchema,
} from '../../sandbox-control/vercel-provider.js';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { initialAllocationState, type AllocationState } from './allocation.js';
import { writeProviderPin } from './allocation-store.js';
import type { Platform } from './platform.js';
import type { StoredProviderPin } from './provider-adapters.js';

const SNAPSHOT_VALIDATOR_REF_KEY = 'byoc_snapshot_validator_ref';

/** The provider ref of the sandbox this validator adopted, or undefined before it adopted one. */
function readSnapshotValidatorRef(
  storage: Pick<DurableObjectStorage, 'get'>
): Promise<string | undefined> {
  return storage.get<string>(SNAPSHOT_VALIDATOR_REF_KEY);
}

/** The adopted provider ref as a storage entry, written in one put with the credential hash. */
function snapshotValidatorRefEntry(providerRef: string): Record<string, string> {
  return { [SNAPSHOT_VALIDATOR_REF_KEY]: providerRef };
}
const snapshotValidatorInputSchema = z
  .object({
    build: z.object({ credentialId: z.uuid(), generation: z.uuid() }).and(byocVercelOwnerSchema),
    allocation: z
      .object({
        providerRef: z.string().min(1),
        locator: vercelProviderLocatorSchema,
        createdAt: z.number().finite(),
        expiresAt: z.number().finite(),
      })
      .strict(),
    credentialHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type SnapshotValidatorInput = z.infer<typeof snapshotValidatorInputSchema>;

/** Adopt only the external sandbox identified by this build generation. */
function snapshotValidatorAllocation(
  sandboxId: string,
  input: SnapshotValidatorInput,
  now: number
): { pin: StoredProviderPin; state: AllocationState } {
  const reference = decodeVercelProviderRef(input.allocation.providerRef);
  if (
    sandboxId !== `ses-byoc-validator-${input.build.generation.replaceAll('-', '')}` ||
    !reference ||
    input.allocation.expiresAt <= Math.max(now, input.allocation.createdAt)
  ) {
    throw new Error('Snapshot validator identity mismatch');
  }
  return {
    pin: {
      provider: 'vercel',
      allocationName: reference.sandboxName,
      configuration: { provider: 'vercel' },
      locator: input.allocation.locator,
      billing: null,
      containment: null,
      byoc: { ...byocVercelOwnerFields(input.build), credentialId: input.build.credentialId },
    },
    state: {
      ...initialAllocationState(),
      kind: 'starting',
      allocationId: input.build.generation,
      providerRef: input.allocation.providerRef,
      firstConnectDeadlineAt: input.allocation.expiresAt,
    },
  };
}

type ValidatorDatabase = ReturnType<typeof drizzle>;

/** The owners the snapshot validator asks. Each answer is read when it is used. */
type ValidatorOwners = {
  allocation: {
    read(): Promise<AllocationState>;
    /** Stores an adopted allocation as it is, without the event reducer. */
    adopt(state: AllocationState): Promise<void>;
  };
  provider: {
    pin(): StoredProviderPin | null;
    /** Serves the sandbox from this pin's adapter; the caller has already stored the pin. */
    use(pin: StoredProviderPin): void;
  };
  wrapper: {
    /** The hash of the credential a wrapper hello must present. */
    expected(): Promise<string | undefined>;
    /**
     * Makes a hello with the credential of this hash acceptable, as a storage entry, so it is
     * written in one put with other keys.
     */
    expect(hash: string): Record<string, string>;
    /** Whether any socket is open on this sandbox. */
    socketsOpen(): boolean;
  };
  sessions: { owner(): Promise<string | null> };
};

/**
 * Adopts the external sandbox a snapshot build started, or, once adopted, admits a new wrapper
 * credential for it while no wrapper is connected.
 */
export async function initializeValidator(
  platform: Platform,
  storage: DurableObjectStorage,
  db: ValidatorDatabase,
  owners: ValidatorOwners,
  input: SnapshotValidatorInput
): Promise<void> {
  const parsed = snapshotValidatorInputSchema.parse(input);
  await platform.enqueue(async () => {
    const adopted = snapshotValidatorAllocation(platform.sandboxId, parsed, Date.now());
    const registered = await readSnapshotValidatorRef(storage);
    const state = await owners.allocation.read();
    if (registered !== undefined) {
      if (
        registered !== parsed.allocation.providerRef ||
        state.providerRef !== registered ||
        JSON.stringify(owners.provider.pin()) !== JSON.stringify(adopted.pin)
      ) {
        throw new Error('Snapshot validator allocation changed');
      }
      if ((await owners.wrapper.expected()) === parsed.credentialHash) return;
      if (owners.wrapper.socketsOpen()) throw new Error('Snapshot validator already connected');
      await storage.put(owners.wrapper.expect(parsed.credentialHash));
      return;
    }
    if (
      state.kind !== 'stopped' ||
      state.unconfirmedProviderRef !== null ||
      owners.provider.pin()?.byoc !== undefined ||
      (await owners.sessions.owner()) !== null
    ) {
      throw new Error('Snapshot validator control is unavailable');
    }
    await storage.transaction(async () => {
      await writeProviderPin(db, adopted.pin);
      await owners.allocation.adopt(adopted.state);
      await storage.put({
        ...snapshotValidatorRefEntry(parsed.allocation.providerRef),
        ...owners.wrapper.expect(parsed.credentialHash),
      });
    });
    owners.provider.use(adopted.pin);
    await platform.reschedule();
  });
}

export async function validatorStatus(
  storage: DurableObjectStorage,
  owners: Pick<ValidatorOwners, 'allocation'>
): Promise<{ physical: string; connection: string }> {
  if (!(await readSnapshotValidatorRef(storage)))
    throw new Error('Snapshot validator is not registered');
  const state = await owners.allocation.read();
  return {
    physical: state.kind === 'stopped' ? 'stopped' : 'running',
    connection: state.kind === 'connected' ? 'ready' : 'connecting',
  };
}

/** Releases the adopted sandbox once the build reports it stopped. */
export async function confirmValidatorStopped(
  platform: Platform,
  storage: DurableObjectStorage,
  owners: Pick<ValidatorOwners, 'allocation'>,
  providerRef: string
): Promise<void> {
  await platform.enqueue(async () => {
    if (!/^ses-byoc-validator-[0-9a-f]{32}$/i.test(platform.sandboxId))
      throw new Error('Snapshot validator identity mismatch');
    const registered = await readSnapshotValidatorRef(storage);
    const state = await owners.allocation.read();
    if (registered === undefined && state.kind === 'stopped') return;
    if (registered !== providerRef) throw new Error('Snapshot validator allocation changed');
    await platform.dispatch({ type: 'provider-gone', at: Date.now() });
  });
}
