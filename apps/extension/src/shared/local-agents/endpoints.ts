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
export const MAX_CACHED_ENDPOINTS = 64;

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

type CachedEndpointSnapshot = {
  endpoints: LocalAgentSavedEndpoint[];
  connectedHubIds: Set<string>;
  expiresAt: number;
  prunedAt: number;
};

const endpointSnapshots = new WeakMap<LocalAgentStorageArea, CachedEndpointSnapshot>();
const endpointCacheGenerations = new WeakMap<LocalAgentStorageArea, number>();

export const invalidateLocalAgentEndpointCache = (storage: LocalAgentStorageArea): void => {
  endpointCacheGenerations.set(storage, (endpointCacheGenerations.get(storage) ?? 0) + 1);
  endpointSnapshots.delete(storage);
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
  // Invalidate before the write so a failed write never leaves a stale snapshot behind.
  invalidateLocalAgentEndpointCache(storage);
  await storage.setItem(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, { endpoints });
};

const copyEndpoint = (endpoint: LocalAgentSavedEndpoint): LocalAgentSavedEndpoint => ({
  ...endpoint,
});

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
    const current = await readEndpoints(storage);

    if (!isUsableStoredEndpoint(endpoint)) {
      return current;
    }

    const next = [
      ...current.filter(stored => stored.hubId !== endpoint.hubId && stored.ws !== endpoint.ws),
      { ...endpoint, lastConnectedAt: pairedAt },
    ];
    await writeEndpoints(storage, next);

    return next;
  });

/** Records that the hub was reachable at `at`; an endpoint removed meanwhile stays removed. */
export const touchLocalAgentEndpoint = (
  storage: LocalAgentStorageArea,
  hubId: string,
  at: number
): Promise<void> =>
  endpointWrites.enqueue(async () => {
    const current = await readEndpoints(storage);
    const touched = current.find(endpoint => endpoint.hubId === hubId);

    if (touched === undefined) {
      return;
    }

    // `current` is this write's own fresh parse, so the stamp can be set in place.
    touched.lastConnectedAt = at;
    await writeEndpoints(storage, current);
  });

/**
 * The endpoints worth dialing. One not connected now that has not been
 * reachable for a day is removed; a connected one's stamp is refreshed once it
 * is an hour old; one stored without a stamp starts its clock now.
 */
export const pruneLocalAgentEndpoints = (
  storage: LocalAgentStorageArea,
  { isConnected, now }: { isConnected: (hubId: string) => boolean; now: number }
): Promise<LocalAgentSavedEndpoint[]> =>
  endpointWrites.enqueue(async () => {
    const cached = endpointSnapshots.get(storage);

    if (cached !== undefined && now >= cached.prunedAt && now < cached.expiresAt) {
      const sameConnections = cached.endpoints.every(
        endpoint => isConnected(endpoint.hubId) === cached.connectedHubIds.has(endpoint.hubId)
      );

      if (sameConnections) {
        return cached.endpoints.map(copyEndpoint);
      }
    }

    const generation = endpointCacheGenerations.get(storage) ?? 0;
    const current = await readEndpoints(storage);
    let changed = false;
    const connectedHubIds = new Set<string>();
    const next: LocalAgentSavedEndpoint[] = [];

    for (const endpoint of current) {
      const stamped = endpoint.lastConnectedAt ?? now;
      const age = now - stamped;
      const connected = isConnected(endpoint.hubId);

      if (connected) {
        connectedHubIds.add(endpoint.hubId);
      }

      if (!connected && age > LOCAL_AGENT_ENDPOINT_STALE_MS) {
        changed = true;
      } else {
        const lastConnectedAt = connected && age > LOCAL_AGENT_ENDPOINT_REFRESH_MS ? now : stamped;

        changed ||= lastConnectedAt !== endpoint.lastConnectedAt;
        next.push({ ...endpoint, lastConnectedAt });
      }
    }

    if (changed) {
      await writeEndpoints(storage, next);
    }

    // Writing invalidates the cache before the write.
    // The prune's own write accounts for one generation bump.
    // Any other bump came from an invalidation after the snapshot was derived.
    // That snapshot must not be overwritten.
    const expectedGeneration = generation + (changed ? 1 : 0);

    if (next.length > MAX_CACHED_ENDPOINTS) {
      invalidateLocalAgentEndpointCache(storage);
    } else {
      let expiresAt = Infinity;

      for (const endpoint of next) {
        const connected = connectedHubIds.has(endpoint.hubId);
        const threshold = connected
          ? LOCAL_AGENT_ENDPOINT_REFRESH_MS
          : LOCAL_AGENT_ENDPOINT_STALE_MS;

        expiresAt = Math.min(expiresAt, endpoint.lastConnectedAt + threshold, now + threshold);
      }

      if (!Number.isFinite(expiresAt)) {
        expiresAt = now + LOCAL_AGENT_ENDPOINT_REFRESH_MS;
      }

      if ((endpointCacheGenerations.get(storage) ?? 0) === expectedGeneration) {
        endpointSnapshots.set(storage, {
          connectedHubIds,
          endpoints: next,
          expiresAt,
          prunedAt: now,
        });
      }
    }

    return next.map(endpoint => copyEndpoint(endpoint));
  });
