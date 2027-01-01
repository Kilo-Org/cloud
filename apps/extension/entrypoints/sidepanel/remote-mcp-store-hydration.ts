import type { RemoteMcpStore } from '../../src/shared/remote-mcp';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';
import {
  loadRemoteMcpStore,
  remoteMcpStoreMutationVersion,
} from '../../src/shared/remote-mcp-storage';
import { remoteMcpStoreAtom } from './agent-chat-atoms';

interface RemoteMcpStoreAtomAccess {
  get(atom: typeof remoteMcpStoreAtom): RemoteMcpStore;
  set(atom: typeof remoteMcpStoreAtom, value: RemoteMcpStore): void;
}

export const hydrateRemoteMcpStore = async ({
  isActive,
  storageArea,
  store,
}: {
  readonly isActive: () => boolean;
  readonly storageArea: RemoteMcpStorageArea;
  readonly store: RemoteMcpStoreAtomAccess;
}): Promise<RemoteMcpStore | undefined> => {
  const initialStore = store.get(remoteMcpStoreAtom);
  const mutationVersion = remoteMcpStoreMutationVersion();

  let loaded: RemoteMcpStore;
  try {
    loaded = await loadRemoteMcpStore(storageArea);
  } catch {
    // A failed hydration leaves the shared store untouched and must not reject.
    return undefined;
  }

  if (!isActive()) {
    return undefined;
  }

  const currentStore = store.get(remoteMcpStoreAtom);
  if (
    remoteMcpStoreMutationVersion() !== mutationVersion ||
    currentStore !== initialStore ||
    initialStore.servers.length > 0
  ) {
    // Live or persisted state is newer than the loaded snapshot; keep using the latest store.
    return currentStore;
  }

  store.set(remoteMcpStoreAtom, loaded);
  return loaded;
};
