import { getDefaultStore } from 'jotai';
import type { RemoteMcpStore } from '../../src/shared/remote-mcp';
import { loadRemoteMcpStore } from '../../src/shared/remote-mcp-storage';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';
import { remoteMcpHydratedAtom, remoteMcpStoreAtom } from './agent-chat-atoms';

type HydrationStore = ReturnType<typeof getDefaultStore>;

/*
 * Hydrate the shared remote MCP store once per account. Returns the hydrated
 * store so callers can continue with background refreshes, or undefined when
 * the caller was cancelled or hydration failed (leaving the marker unset so a
 * later mount can retry).
 */
export const hydrateRemoteMcpStore = async ({
  isCancelled,
  storageArea,
  store = getDefaultStore(),
}: {
  readonly isCancelled?: () => boolean;
  readonly storageArea: RemoteMcpStorageArea;
  readonly store?: HydrationStore;
}): Promise<RemoteMcpStore | undefined> => {
  if (store.get(remoteMcpHydratedAtom)) {
    return store.get(remoteMcpStoreAtom);
  }
  try {
    const loaded = await loadRemoteMcpStore(storageArea);
    if (isCancelled?.() === true) {
      return undefined;
    }
    store.set(remoteMcpStoreAtom, loaded);
    store.set(remoteMcpHydratedAtom, true);
    return loaded;
  } catch {
    // A failed hydration leaves the shared store untouched and must not reject.
    return undefined;
  }
};
