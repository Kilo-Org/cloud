import type { RemoteMcpStore } from '../../src/shared/remote-mcp';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';
import { loadRemoteMcpStore } from '../../src/shared/remote-mcp-storage';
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

  const loaded = await loadRemoteMcpStore(storageArea).catch(() => null);
  if (loaded === null) {
    // A failed hydration leaves the shared store untouched and must not reject.
    return undefined;
  }

  if (!isActive()) {
    return undefined;
  }

  const currentStore = store.get(remoteMcpStoreAtom);
  if (currentStore !== initialStore) {
    // A live update landed while the serialized persisted snapshot was loading; keep it.
    return currentStore;
  }

  // Loads are serialized with persisted mutations, so the snapshot includes any queued mutations.
  // Publishing it also reconciles persisted changes that never wrote the shared atom.
  // This includes status updates and edits from another panel window.
  store.set(remoteMcpStoreAtom, loaded);
  return loaded;
};
