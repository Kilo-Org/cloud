/* eslint-disable typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type over interface */
import { z } from 'zod';
import { createSerialAsyncChain } from '../serial-async-chain';
import { isUsableStoredEndpoint, localAgentStoredEndpointSchema } from './pairing';
import type { LocalAgentStoredEndpoint } from './pairing';
import type { LocalAgentStorageArea } from './storage';

/*
 * Pairing endpoints are stored in `storage.local` so a service-worker restart
 * can redial without the user repeating pairing (SPEC "Loopback pairing").
 * Values are filtered through the loopback rules on every read: nothing
 * non-loopback and no short key is ever treated as an endpoint.
 *
 * A hub that exits never comes back under its id (every hub start has a new
 * one), so an endpoint that stays unreachable is removed: at once when a newer
 * pairing takes over its socket URL, otherwise after a day without a connection.
 * A live connection refreshes its stamp hourly, so a worker restart never finds
 * a long-connected hub looking a day old.
 */

export const LOCAL_AGENT_ENDPOINTS_STORAGE_KEY = 'local:kiloLocalAgentEndpoints';
export const LOCAL_AGENT_ENDPOINT_STALE_MS = 24 * 60 * 60 * 1000;
export const LOCAL_AGENT_ENDPOINT_REFRESH_MS = 60 * 60 * 1000;
export const LOCAL_AGENT_ENDPOINT_CACHE_TTL_MS = 5 * 60 * 1000;
export const LOCAL_AGENT_ENDPOINT_CACHE_MAX_ENDPOINTS = 64;

export const storedEndpointSchema = localAgentStoredEndpointSchema.extend({
  lastConnectedAt: z.number().optional(),
});

const storedEndpointsSchema = z
  .object({
    endpoints: z.array(storedEndpointSchema).default([]),
  })
  .strip();

export type { LocalAgentStoredEndpoint } from './pairing';

/** A stored endpoint and the last time its hub was reachable: paired, connected, or disconnected. */
export type LocalAgentSavedEndpoint = LocalAgentStoredEndpoint & { lastConnectedAt: number };

/* Endpoints written before the stamp existed have none until the next prune. */
type LocalAgentReadEndpoint = z.infer<typeof storedEndpointSchema>;

/* Two pairing navigations can land in the same tick; one queue keeps every
   read-modify-write on the endpoints key ordered. */
const endpointWrites = createSerialAsyncChain();

type EndpointCacheEntry = {
  endpoints: LocalAgentReadEndpoint[];
  loadedAt: number;
  generation: number;
};

type EndpointCacheSlot = {
  entry: EndpointCacheEntry | undefined;
  generation: number;
};

/* Parsed snapshots are cached per storage area so the watchdog's sub-minute
   ticks do not reread and reparse an unchanged payload. */
const endpointCacheSlots = new WeakMap<LocalAgentStorageArea, EndpointCacheSlot>();

const cacheSlotFor = (storage: LocalAgentStorageArea): EndpointCacheSlot => {
  let slot = endpointCacheSlots.get(storage);

  if (slot === undefined) {
    slot = { entry: undefined, generation: 0 };
    endpointCacheSlots.set(storage, slot);
  }

  return slot;
};

export const invalidateLocalAgentEndpointCache = (storage: LocalAgentStorageArea): void => {
  const slot = cacheSlotFor(storage);

  slot.generation += 1;
  slot.entry = undefined;
};

/** Clears the cache again after endpoint writes already queued when a host stops settle. */
export const invalidateLocalAgentEndpointCacheAfterWrites = (
  storage: LocalAgentStorageArea
): Promise<void> =>
  endpointWrites.enqueue(() => {
    invalidateLocalAgentEndpointCache(storage);

    return Promise.resolve();
  });

const copyEndpoints = (endpoints: readonly LocalAgentReadEndpoint[]): LocalAgentReadEndpoint[] =>
  endpoints.map(endpoint => ({ ...endpoint }));

const withLastConnectedAt = <TEndpoint extends LocalAgentReadEndpoint>(
  endpoint: TEndpoint,
  lastConnectedAt: number
): TEndpoint & { lastConnectedAt: number } => ({ ...endpoint, lastConnectedAt });

// eslint-disable-next-line max-params -- A cache write needs the storage slot, generation, endpoints, and load time.
const rememberEndpoints = (
  storage: LocalAgentStorageArea,
  generation: number,
  endpoints: LocalAgentReadEndpoint[],
  loadedAt: number
): void => {
  const slot = cacheSlotFor(storage);

  // A newer invalidation wins over an older load or write result.
  if (slot.generation !== generation) {
    return;
  }

  if (endpoints.length > LOCAL_AGENT_ENDPOINT_CACHE_MAX_ENDPOINTS) {
    slot.entry = undefined;

    return;
  }

  slot.entry = { endpoints: copyEndpoints(endpoints), generation, loadedAt };
};

const readEndpoints = async (storage: LocalAgentStorageArea): Promise<LocalAgentReadEndpoint[]> => {
  const parsed = storedEndpointsSchema.safeParse(
    await storage.getItem(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)
  );

  if (!parsed.success) {
    return [];
  }

  const byHub = new Map<string, LocalAgentReadEndpoint>();

  for (const endpoint of parsed.data.endpoints) {
    if (isUsableStoredEndpoint(endpoint)) {
      byHub.set(endpoint.hubId, endpoint);
    }
  }

  return [...byHub.values()];
};

const writeEndpoints = async (
  storage: LocalAgentStorageArea,
  endpoints: LocalAgentReadEndpoint[]
): Promise<void> => {
  try {
    await storage.setItem(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, { endpoints });
  } catch (error) {
    invalidateLocalAgentEndpointCache(storage);
    throw error;
  }
};

const readSnapshot = async (
  storage: LocalAgentStorageArea,
  now: number
): Promise<LocalAgentReadEndpoint[]> => {
  const slot = cacheSlotFor(storage);
  const { entry } = slot;

  if (
    entry !== undefined &&
    entry.generation === slot.generation &&
    now >= entry.loadedAt &&
    now - entry.loadedAt < LOCAL_AGENT_ENDPOINT_CACHE_TTL_MS
  ) {
    return copyEndpoints(entry.endpoints);
  }

  const { generation } = slot;
  const endpoints = await readEndpoints(storage);

  rememberEndpoints(storage, generation, endpoints, now);

  return endpoints;
};

export const loadLocalAgentEndpoints = (
  storage: LocalAgentStorageArea
): Promise<LocalAgentReadEndpoint[]> => readEndpoints(storage);

/**
 * Stores (or replaces by hubId) one endpoint that just paired; unusable
 * endpoints are dropped. An older endpoint on the same socket URL belongs to a
 * hub that no longer listens there, so it goes too.
 */
export const saveLocalAgentEndpoint = (
  storage: LocalAgentStorageArea,
  endpoint: LocalAgentStoredEndpoint,
  pairedAt: number
): Promise<LocalAgentReadEndpoint[]> =>
  endpointWrites.enqueue(async () => {
    const { generation } = cacheSlotFor(storage);
    const current = await readEndpoints(storage);

    if (!isUsableStoredEndpoint(endpoint)) {
      rememberEndpoints(storage, generation, current, pairedAt);

      return current;
    }

    const next = [
      ...current.filter(stored => stored.hubId !== endpoint.hubId && stored.ws !== endpoint.ws),
      { ...endpoint, lastConnectedAt: pairedAt },
    ];
    await writeEndpoints(storage, next);
    rememberEndpoints(storage, generation, next, pairedAt);

    return next;
  });

/** Records that the hub was reachable at `at`; an endpoint removed meanwhile stays removed. */
export const touchLocalAgentEndpoint = (
  storage: LocalAgentStorageArea,
  hubId: string,
  at: number
): Promise<void> =>
  endpointWrites.enqueue(async () => {
    const { generation } = cacheSlotFor(storage);
    const current = await readEndpoints(storage);
    const touched = current.find(endpoint => endpoint.hubId === hubId);

    if (touched === undefined) {
      rememberEndpoints(storage, generation, current, at);

      return;
    }

    const next = current.map(endpoint =>
      endpoint.hubId === hubId ? withLastConnectedAt(endpoint, at) : endpoint
    );
    await writeEndpoints(storage, next);
    rememberEndpoints(storage, generation, next, at);
  });

/**
 * The endpoints worth dialing. One not connected now that has not been
 * reachable for a day is removed; a connected one's stamp is refreshed once it
 * is an hour old; one stored without a stamp starts its clock now.
 */
const pruneEndpoints = async (
  storage: LocalAgentStorageArea,
  { isConnected, now }: { isConnected: (hubId: string) => boolean; now: number }
): Promise<LocalAgentSavedEndpoint[]> => {
  const { generation } = cacheSlotFor(storage);
  const current = await readSnapshot(storage, now);

  // Another context invalidated the cache while the snapshot loaded; reread before acting on it.
  if (cacheSlotFor(storage).generation !== generation) {
    return pruneEndpoints(storage, { isConnected, now });
  }

  let changed = false;
  const next = current.flatMap(endpoint => {
    const stamped = endpoint.lastConnectedAt ?? now;
    const age = now - stamped;
    const connected = isConnected(endpoint.hubId);

    if (!connected && age > LOCAL_AGENT_ENDPOINT_STALE_MS) {
      changed = true;

      return [];
    }

    const lastConnectedAt = connected && age > LOCAL_AGENT_ENDPOINT_REFRESH_MS ? now : stamped;

    changed ||= lastConnectedAt !== endpoint.lastConnectedAt;

    return [withLastConnectedAt(endpoint, lastConnectedAt)];
  });

  if (changed) {
    await writeEndpoints(storage, next);
    rememberEndpoints(storage, generation, next, now);
  }

  return next;
};

export const pruneLocalAgentEndpoints = (
  storage: LocalAgentStorageArea,
  { isConnected, now }: { isConnected: (hubId: string) => boolean; now: number }
): Promise<LocalAgentSavedEndpoint[]> =>
  endpointWrites.enqueue(() => pruneEndpoints(storage, { isConnected, now }));
