import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import type { RemoteMcpServer } from '../../src/shared/remote-mcp';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';
import {
  REMOTE_MCP_STORAGE_KEY,
  REMOTE_MCP_TOOLS_STORAGE_KEY,
  updateRemoteMcpServerStatus,
  updateRemoteMcpStore,
} from '../../src/shared/remote-mcp-storage';
import { remoteMcpStoreAtom } from './agent-chat-atoms';
import { hydrateRemoteMcpStore } from './remote-mcp-store-hydration';

const server: RemoteMcpServer = {
  allowInSafeMode: false,
  auth: { type: 'none' },
  cachedTools: [],
  displayName: 'Remote MCP',
  enabled: true,
  id: 'server-1',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
  slug: 'remote-mcp',
  status: 'connected',
  url: 'https://remote.example.test/mcp',
};

const createStorage = (initialServer?: RemoteMcpServer) => {
  const values = new Map<string, unknown>();
  if (initialServer !== undefined) {
    values.set(REMOTE_MCP_STORAGE_KEY, { servers: [initialServer] });
    values.set(REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [initialServer.id]: [] } });
  }
  const storage: RemoteMcpStorageArea = {
    getItem: key => values.get(key),
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
  return storage;
};

describe('remote MCP store hydration', () => {
  it('publishes the loaded snapshot when a persisted mutation was queued before hydration', async () => {
    const storage = createStorage();
    const store = createStore();
    const update = updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: { servers: [server] },
    }));

    const hydrated = await hydrateRemoteMcpStore({
      isActive: () => true,
      storageArea: storage,
      store,
    });
    await update;

    expect(hydrated).toStrictEqual({ servers: [server] });
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [server] });
  });

  it('publishes persisted changes that never wrote the shared atom', async () => {
    const storage = createStorage(server);
    const store = createStore();
    store.set(remoteMcpStoreAtom, { servers: [server] });
    await updateRemoteMcpServerStatus(storage, server.id, { status: 'needs_auth' });

    const hydrated = await hydrateRemoteMcpStore({
      isActive: () => true,
      storageArea: storage,
      store,
    });

    expect(hydrated?.servers[0]?.status).toBe('needs_auth');
    expect(store.get(remoteMcpStoreAtom).servers[0]?.status).toBe('needs_auth');
  });
});
