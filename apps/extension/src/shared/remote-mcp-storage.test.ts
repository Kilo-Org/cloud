/* eslint-disable max-lines, typescript/no-unsafe-type-assertion, unicorn/no-useless-undefined, vitest/max-expects, vitest/no-conditional-in-test -- Storage fakes branch on keys, tests assert paired key/value writes and untyped payloads, and the concurrent-update case resolves an undefined tools read. */
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_CACHED_TOOL_DESCRIPTION_CHARS,
  MAX_CACHED_TOOLS_BYTES_PER_SERVER,
  MAX_CACHED_TOOLS_PER_SERVER,
  MAX_CACHED_TOOLS_TOTAL_BYTES,
  MAX_CACHED_TOOL_SCHEMA_BYTES,
  REMOTE_MCP_REVISION_STORAGE_KEY,
  REMOTE_MCP_STORAGE_KEY,
  REMOTE_MCP_TOOLS_STORAGE_KEY,
  loadRemoteMcpOAuthState,
  loadRemoteMcpSnapshotWithRetry,
  loadRemoteMcpStore,
  loadRemoteMcpStoreRevision,
  loadRemoteMcpStoreSnapshot,
  normalizeRemoteMcpStore,
  remoteMcpStoreMutationVersion,
  updateRemoteMcpOAuthState,
  updateRemoteMcpServerStatus,
  updateRemoteMcpStore,
  upsertRemoteMcpServer,
  withoutRemoteMcpServerIf,
} from './remote-mcp-storage';
import { normalizeRemoteMcpUrl } from './remote-mcp-url';
import { setAccountScope } from './account-scope';
import type { RemoteMcpStore } from './remote-mcp';
import type { RemoteMcpStorageArea } from './remote-mcp-storage';

const createStorage = (
  initialValue?: unknown
): RemoteMcpStorageArea & {
  readonly value: unknown;
  readonly values: Map<string, unknown>;
  readonly writes: string[];
} => {
  const values = new Map<string, unknown>();
  if (initialValue !== undefined) {
    values.set(REMOTE_MCP_STORAGE_KEY, initialValue);
  }
  const writes: string[] = [];

  return {
    getItem: key => values.get(key),
    setItem: (key, value) => {
      writes.push(key);
      values.set(key, value);
    },
    get value() {
      return values.get(REMOTE_MCP_STORAGE_KEY);
    },
    values,
    writes,
  };
};

const savedServer = {
  allowInSafeMode: false,
  auth: { token: 'token-1', type: 'bearer' } as const,
  cachedTools: [{ description: 'Tool', inputSchema: { type: 'object' }, name: 'tool' }],
  displayName: 'Remote MCP',
  enabled: true,
  id: 'server-1',
  lastConnectedAt: '2026-06-30T12:00:00.000Z',
  lastError: 'old error',
  slug: 'remote-mcp',
  status: 'connected',
  url: 'https://remote.example/mcp',
} satisfies RemoteMcpStore['servers'][number];

const savedServerMetadata = {
  allowInSafeMode: savedServer.allowInSafeMode,
  displayName: savedServer.displayName,
  enabled: savedServer.enabled,
  id: savedServer.id,
  slug: savedServer.slug,
  url: savedServer.url,
};

const savedServerRecord = {
  allowInSafeMode: savedServer.allowInSafeMode,
  auth: savedServer.auth,
  displayName: savedServer.displayName,
  enabled: savedServer.enabled,
  id: savedServer.id,
  lastConnectedAt: savedServer.lastConnectedAt,
  lastError: savedServer.lastError,
  slug: savedServer.slug,
  status: savedServer.status,
  url: savedServer.url,
};

describe('remote MCP URL policy', () => {
  it('normalizes accepted URLs and rejects non-local HTTP URLs', () => {
    expect(normalizeRemoteMcpUrl(' https://remote.example/mcp/ ')).toBe(
      'https://remote.example/mcp'
    );
    expect(normalizeRemoteMcpUrl('http://localhost:8787/mcp')).toBe('http://localhost:8787/mcp');
    expect(normalizeRemoteMcpUrl('http://127.0.0.1:8787/mcp')).toBe('http://127.0.0.1:8787/mcp');
    expect(() => normalizeRemoteMcpUrl('http://remote.example/mcp')).toThrow(
      'Remote MCP URL must use HTTPS unless it points to localhost.'
    );
  });

  it('rejects URL credentials and fragments', () => {
    expect(() => normalizeRemoteMcpUrl('https://token@remote.example/mcp')).toThrow(
      'Remote MCP URL must not include credentials.'
    );
    expect(() => normalizeRemoteMcpUrl('https://remote.example/mcp#tools')).toThrow(
      'Remote MCP URL must not include a fragment.'
    );
    expect(() => normalizeRemoteMcpUrl('https://remote.example/mcp#')).toThrow(
      'Remote MCP URL must not include a fragment.'
    );
    expect(() => normalizeRemoteMcpUrl('https://remote.example/mcp?base=/#')).toThrow(
      'Remote MCP URL must not include a fragment.'
    );
  });

  it('preserves query strings while normalizing path trailing slashes', () => {
    expect(normalizeRemoteMcpUrl('https://remote.example/mcp/?base=/')).toBe(
      'https://remote.example/mcp?base=/'
    );
    expect(normalizeRemoteMcpUrl('https://REMOTE.example:443/mcp/')).toBe(
      'https://remote.example/mcp'
    );
  });
});

describe('remote MCP storage', () => {
  it('returns an empty store for missing and malformed storage', async () => {
    await expect(loadRemoteMcpStore(createStorage())).resolves.toStrictEqual({ servers: [] });
    expect(normalizeRemoteMcpStore({ servers: [{ ...savedServer, id: '' }] })).toStrictEqual({
      servers: [],
    });
    expect(
      normalizeRemoteMcpStore({
        servers: [
          { ...savedServer, id: 'invalid-url', url: 'http://remote.example/mcp' },
          { ...savedServer, id: 'normalized-url', url: 'https://remote.example/mcp/' },
        ],
      })
    ).toStrictEqual({
      servers: [{ ...savedServer, id: 'normalized-url', url: 'https://remote.example/mcp' }],
    });
    expect(normalizeRemoteMcpStore({ wrong: true })).toStrictEqual({ servers: [] });
  });

  it('keeps the first server when persisted normalized URLs collide', () => {
    expect(
      normalizeRemoteMcpStore({
        servers: [
          { ...savedServer, id: 'first', url: 'https://remote.example/mcp/' },
          { ...savedServer, id: 'second', url: 'https://remote.example/mcp' },
          { ...savedServer, id: 'third', url: 'https://other.example/mcp' },
        ],
      })
    ).toStrictEqual({
      servers: [
        { ...savedServer, id: 'first', url: 'https://remote.example/mcp' },
        { ...savedServer, id: 'third', url: 'https://other.example/mcp' },
      ],
    });
  });

  it('keeps the first server when persisted IDs collide', async () => {
    const first = { ...savedServer, url: 'https://first.example/mcp' };
    const second = { ...savedServer, url: 'https://second.example/mcp' };

    expect(normalizeRemoteMcpStore({ servers: [first, second] })).toStrictEqual({
      servers: [first],
    });

    const storage = createStorage();
    storage.values.set(REMOTE_MCP_STORAGE_KEY, {
      servers: [
        { ...savedServerRecord, url: 'https://first.example/mcp' },
        { ...savedServerRecord, url: 'https://second.example/mcp' },
      ],
    });
    storage.values.set(REMOTE_MCP_TOOLS_STORAGE_KEY, {
      tools: { [savedServer.id]: savedServer.cachedTools },
    });
    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({ servers: [first] });
  });

  it('strips unknown persisted fields instead of dropping otherwise valid entries', () => {
    expect(
      normalizeRemoteMcpStore({
        futureStoreField: true,
        servers: [
          {
            ...savedServer,
            auth: { futureAuthField: true, token: 'token-1', type: 'bearer' },
            cachedTools: [
              {
                description: 'Tool',
                futureToolField: true,
                inputSchema: { type: 'object' },
                name: 'tool',
              },
            ],
            futureServerField: true,
          },
        ],
      })
    ).toStrictEqual({ servers: [savedServer] });
  });

  it('round-trips persisted oauth tokens, client info, and code verifier', () => {
    const oauthServer = {
      ...savedServer,
      auth: {
        oauth: {
          clientInformation: { client_id: 'client-abc' },
          codeVerifier: 'verifier-xyz',
          tokens: { access_token: 'access-123', token_type: 'Bearer' },
        },
        type: 'oauth',
      } as const,
    };

    expect(normalizeRemoteMcpStore({ servers: [oauthServer] })).toStrictEqual({
      servers: [oauthServer],
    });
  });

  it('drops malformed oauth state to no-oauth instead of throwing', () => {
    const result = normalizeRemoteMcpStore({
      servers: [
        {
          ...savedServer,
          auth: { oauth: { tokens: { token_type: 'Bearer' } }, type: 'oauth' },
        },
      ],
    });

    expect(result.servers).toStrictEqual([{ ...savedServer, auth: { type: 'oauth' } }]);
  });

  it('loads and saves through the sign-out-covered local storage key', async () => {
    const storage = createStorage({ servers: [savedServer] });

    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({ servers: [savedServer] });
    await updateRemoteMcpStore(storage, () => ({ result: undefined, store: { servers: [] } }));

    expect(storage.value).toStrictEqual({ servers: [] });
    expect(storage.values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({ tools: {} });
  });

  it('splits cached tools from server metadata under the account-scoped tools key', async () => {
    const storage = createStorage();
    const serverRecord = {
      allowInSafeMode: savedServer.allowInSafeMode,
      auth: savedServer.auth,
      displayName: savedServer.displayName,
      enabled: savedServer.enabled,
      id: savedServer.id,
      lastConnectedAt: savedServer.lastConnectedAt,
      lastError: savedServer.lastError,
      slug: savedServer.slug,
      status: savedServer.status,
      url: savedServer.url,
    };

    await updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: { servers: [savedServer] },
    }));

    expect(storage.values.get(REMOTE_MCP_STORAGE_KEY)).toStrictEqual({ servers: [serverRecord] });
    expect(storage.values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
      tools: { [savedServer.id]: savedServer.cachedTools },
    });
    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({ servers: [savedServer] });
  });

  it('keeps valid cached tools when an entry has an empty description or is malformed', async () => {
    const validTools = [
      { description: '', inputSchema: { type: 'object' }, name: 'empty-description' },
      { description: 'Valid', inputSchema: { type: 'object' }, name: 'valid' },
    ];
    const storage = createStorage({
      servers: [
        {
          ...savedServer,
          cachedTools: [
            ...validTools,
            { description: 'Broken', inputSchema: 'not-an-object', name: 'broken' },
          ],
        },
      ],
    });

    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({
      servers: [{ ...savedServer, cachedTools: validTools }],
    });
    expect(
      upsertRemoteMcpServer(
        { servers: [{ ...savedServer, cachedTools: validTools }] },
        { ...savedServer, cachedTools: validTools, status: 'needs_auth' }
      ).servers[0]?.cachedTools
    ).toStrictEqual(validTools);
  });

  it('loads legacy inline cached tools and migrates them on the next write', async () => {
    const storage = createStorage({ servers: [savedServer] });

    const legacyStore = await loadRemoteMcpStore(storage);
    expect(legacyStore).toStrictEqual({ servers: [savedServer] });

    await updateRemoteMcpStore(storage, store => ({
      result: undefined,
      store: {
        servers: store.servers.map(server => ({ ...server, enabled: false })),
      },
    }));

    const storedServers = storage.values.get(REMOTE_MCP_STORAGE_KEY) as {
      readonly servers: readonly Record<string, unknown>[];
    };
    expect(storedServers.servers[0]).not.toHaveProperty('cachedTools');
    expect(storage.values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
      tools: { [savedServer.id]: savedServer.cachedTools },
    });
    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({
      servers: [{ ...savedServer, enabled: false }],
    });
  });

  it('persists a full store replacement through the serialized update path', async () => {
    const storage = createStorage({ servers: [savedServer] });
    const replacement = {
      ...savedServer,
      displayName: 'Renamed Server',
      status: 'connected' as const,
    };

    const outcome = await updateRemoteMcpStore(storage, () => ({
      result: 'ok',
      store: { servers: [replacement] },
    }));

    expect(outcome).toStrictEqual({ result: 'ok', status: 'applied' });
    expect(storage.values.get(REMOTE_MCP_STORAGE_KEY)).toMatchObject({
      servers: [{ displayName: 'Renamed Server', status: 'connected' }],
    });
    expect(storage.values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
      tools: { [savedServer.id]: savedServer.cachedTools },
    });
    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({ servers: [replacement] });
  });

  it('skips rewriting cached tools when an update leaves them unchanged', async () => {
    const storage = createStorage();
    await updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: { servers: [savedServer] },
    }));
    storage.writes.length = 0;

    const outcome = await updateRemoteMcpStore(storage, store => ({
      result: undefined,
      store: {
        servers: store.servers.map(server => ({ ...server, status: 'needs_auth' as const })),
      },
    }));

    expect(outcome.status).toBe('applied');
    expect(storage.writes).toStrictEqual([
      REMOTE_MCP_REVISION_STORAGE_KEY,
      REMOTE_MCP_STORAGE_KEY,
      REMOTE_MCP_REVISION_STORAGE_KEY,
    ]);
  });

  it('migrates legacy inline cached tools when missing split keys read as null', async () => {
    const values = new Map<string, unknown>([[REMOTE_MCP_STORAGE_KEY, { servers: [savedServer] }]]);
    const storage: RemoteMcpStorageArea = {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
    };

    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({ servers: [savedServer] });
    await updateRemoteMcpStore(storage, store => ({
      result: undefined,
      store: { servers: store.servers.map(server => ({ ...server, enabled: false })) },
    }));

    expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
      tools: { [savedServer.id]: savedServer.cachedTools },
    });
    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({
      servers: [{ ...savedServer, enabled: false }],
    });
  });

  it('strips unknown draft fields and omits cleared connection fields on upsert', () => {
    const store = upsertRemoteMcpServer({ servers: [savedServer] }, {
      ...savedServer,
      auth: {
        futureAuthField: true,
        oauth: { codeVerifier: '', tokens: { token_type: 'Bearer' } },
        type: 'oauth',
      },
      futureServerField: true,
      url: 'https://other.example/mcp',
    } as unknown as Parameters<typeof upsertRemoteMcpServer>[1]);
    const [server] = store.servers;

    expect(server).toStrictEqual({
      allowInSafeMode: savedServer.allowInSafeMode,
      auth: { type: 'oauth' },
      cachedTools: [],
      displayName: savedServer.displayName,
      enabled: savedServer.enabled,
      id: savedServer.id,
      slug: savedServer.slug,
      status: 'untested',
      url: 'https://other.example/mcp',
    });
    expect(server).not.toHaveProperty('lastConnectedAt');
    expect(server).not.toHaveProperty('lastError');
  });

  it('normalizes oauth state updates and resets connection state when switching from bearer', async () => {
    const storage = createStorage();
    await updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: { servers: [savedServer] },
    }));

    const outcome = await updateRemoteMcpOAuthState(storage, savedServer.id, {
      futureStateField: true,
      tokens: { access_token: 'oauth-token', token_type: 'Bearer' },
    } as Parameters<typeof updateRemoteMcpOAuthState>[2]);

    expect(outcome.status).toBe('applied');
    expect(storage.value).toStrictEqual({
      servers: [
        {
          allowInSafeMode: savedServer.allowInSafeMode,
          auth: {
            oauth: { tokens: { access_token: 'oauth-token', token_type: 'Bearer' } },
            type: 'oauth',
          },
          displayName: savedServer.displayName,
          enabled: savedServer.enabled,
          id: savedServer.id,
          slug: savedServer.slug,
          status: 'untested',
          url: savedServer.url,
        },
      ],
    });
    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({
      servers: [
        {
          allowInSafeMode: savedServer.allowInSafeMode,
          auth: {
            oauth: { tokens: { access_token: 'oauth-token', token_type: 'Bearer' } },
            type: 'oauth',
          },
          cachedTools: [],
          displayName: savedServer.displayName,
          enabled: savedServer.enabled,
          id: savedServer.id,
          slug: savedServer.slug,
          status: 'untested',
          url: savedServer.url,
        },
      ],
    });
  });

  it('removes tool entries for deleted servers whose cached tools were cleared', async () => {
    const storage = createStorage();
    await updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: { servers: [{ ...savedServer, cachedTools: [] }] },
    }));
    storage.writes.length = 0;

    await updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: { servers: [] },
    }));

    expect(storage.writes).toStrictEqual([
      REMOTE_MCP_REVISION_STORAGE_KEY,
      REMOTE_MCP_TOOLS_STORAGE_KEY,
      REMOTE_MCP_STORAGE_KEY,
      REMOTE_MCP_REVISION_STORAGE_KEY,
    ]);
    expect(storage.values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({ tools: {} });
  });

  it('restores cached tools when the server write fails after the tools write', async () => {
    const values = new Map<string, unknown>([
      [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
      [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
    ]);
    const storage: RemoteMcpStorageArea = {
      getItem: key => values.get(key),
      setItem: (key, value) => {
        if (key === REMOTE_MCP_STORAGE_KEY) {
          throw new Error('server write failed');
        }
        values.set(key, value);
      },
    };

    await expect(
      updateRemoteMcpStore(storage, store => ({
        result: undefined,
        store: {
          servers: store.servers.map(server => ({
            ...server,
            cachedTools: [{ inputSchema: { type: 'object' }, name: 'replacement' }],
          })),
        },
      }))
    ).rejects.toThrow('server write failed');
    expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
      tools: { [savedServer.id]: savedServer.cachedTools },
    });
    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({ servers: [savedServer] });
    await expect(loadRemoteMcpStoreRevision(storage)).resolves.toBeTruthy();
  });

  it('leaves the sentinel instead of publishing a revision when a rollback restore fails', async () => {
    vi.useFakeTimers();
    try {
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      let toolsWrites = 0;
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          if (key === REMOTE_MCP_STORAGE_KEY) {
            throw new Error('server write failed');
          }
          if (key === REMOTE_MCP_TOOLS_STORAGE_KEY) {
            toolsWrites += 1;
            if (toolsWrites > 1) {
              throw new Error('tools restore failed');
            }
          }
          values.set(key, value);
        },
      };

      await expect(
        updateRemoteMcpStore(storage, store => ({
          result: undefined,
          store: {
            servers: store.servers.map(server => ({ ...server, cachedTools: [] })),
          },
        }))
      ).rejects.toThrow('server write failed');
      const revision = values.get(REMOTE_MCP_REVISION_STORAGE_KEY);
      expect(revision).toBeTypeOf('string');
      expect(String(revision).startsWith('in-progress:')).toBe(true);
      await expect(loadRemoteMcpStoreRevision(storage)).resolves.toBeUndefined();

      const snapshot = Promise.allSettled([loadRemoteMcpStoreSnapshot(storage)]);
      await vi.advanceTimersByTimeAsync(400);
      const [snapshotResult] = await snapshot;
      expect(snapshotResult).toMatchObject({
        reason: { message: 'Remote MCP store changed while loading.' },
        status: 'rejected',
      });

      const oauth = Promise.allSettled([
        updateRemoteMcpOAuthState(storage, savedServer.id, {
          tokens: { access_token: 'oauth-token', token_type: 'Bearer' },
        }),
      ]);
      await vi.advanceTimersByTimeAsync(400);
      const [oauthResult] = await oauth;
      expect(oauthResult).toMatchObject({
        reason: { message: 'Remote MCP store is busy; retry the update.' },
        status: 'rejected',
      });
      expect(values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).toBe(revision);

      const status = Promise.allSettled([
        updateRemoteMcpServerStatus(storage, savedServer.id, { status: 'needs_auth' }),
      ]);
      await vi.advanceTimersByTimeAsync(400);
      const [statusResult] = await status;
      expect(statusResult).toMatchObject({
        reason: { message: 'Remote MCP store is busy; retry the update.' },
        status: 'rejected',
      });
      expect(values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).toBe(revision);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores the journaled known-good pair after a failed rollback instead of canonicalizing torn data', async () => {
    vi.useFakeTimers();
    try {
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      let toolsWrites = 0;
      let failServerWrite = true;
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          if (key === REMOTE_MCP_STORAGE_KEY && failServerWrite) {
            failServerWrite = false;
            throw new Error('server write failed');
          }
          if (key === REMOTE_MCP_TOOLS_STORAGE_KEY) {
            toolsWrites += 1;
            if (toolsWrites === 2) {
              throw new Error('tools restore failed');
            }
          }
          values.set(key, value);
        },
      };

      await expect(
        updateRemoteMcpStore(storage, store => ({
          result: undefined,
          store: {
            servers: store.servers.map(server => ({ ...server, cachedTools: [] })),
          },
        }))
      ).rejects.toThrow('server write failed');
      const torn = String(values.get(REMOTE_MCP_REVISION_STORAGE_KEY));
      expect(torn.startsWith('in-progress:torn:')).toBe(true);

      await vi.advanceTimersByTimeAsync(3000);
      const recovered = await loadRemoteMcpStoreSnapshot(storage);
      expect(recovered.revision).toBeTruthy();
      expect(String(recovered.revision).startsWith('in-progress')).toBe(false);
      expect(recovered.store.servers).toStrictEqual([savedServer]);
      expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
        tools: { [savedServer.id]: savedServer.cachedTools },
      });
      expect(values.get(REMOTE_MCP_STORAGE_KEY)).toStrictEqual({ servers: [savedServerRecord] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers journaled values when publishing a torn sentinel fails after a partial rollback', async () => {
    vi.useFakeTimers();
    try {
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      let toolsWrites = 0;
      let failServerWrite = true;
      let failTornPublish = true;
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          if (key === REMOTE_MCP_STORAGE_KEY && failServerWrite) {
            failServerWrite = false;
            throw new Error('server write failed');
          }
          if (key === REMOTE_MCP_TOOLS_STORAGE_KEY) {
            toolsWrites += 1;
            if (toolsWrites === 2) {
              throw new Error('tools restore failed');
            }
          }
          if (
            key === REMOTE_MCP_REVISION_STORAGE_KEY &&
            failTornPublish &&
            typeof value === 'string' &&
            value.startsWith('in-progress:torn:')
          ) {
            failTornPublish = false;
            throw new Error('torn sentinel write failed');
          }
          values.set(key, value);
        },
      };

      await expect(
        updateRemoteMcpStore(storage, store => ({
          result: undefined,
          store: {
            servers: store.servers.map(server => ({ ...server, cachedTools: [] })),
          },
        }))
      ).rejects.toThrow('server write failed');
      const sentinel = String(values.get(REMOTE_MCP_REVISION_STORAGE_KEY));
      expect(sentinel.startsWith('in-progress:')).toBe(true);
      expect(sentinel.startsWith('in-progress:torn:')).toBe(false);

      await vi.advanceTimersByTimeAsync(3000);
      const recovered = await loadRemoteMcpStoreSnapshot(storage);
      expect(recovered.revision).toBeTruthy();
      expect(recovered.revision).not.toContain('in-progress');
      expect(recovered.store.servers).toStrictEqual([savedServer]);
      expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
        tools: { [savedServer.id]: savedServer.cachedTools },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('repairs a stable revision whose invalidation journal survived a failed torn swap', async () => {
    vi.stubGlobal('navigator', {});
    try {
      const foreignTools = [{ description: 'Foreign tool', inputSchema: {}, name: 'foreign' }];
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      let foreignCommitted = false;
      let failTornWrite = true;
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          if (
            key === REMOTE_MCP_REVISION_STORAGE_KEY &&
            failTornWrite &&
            typeof value === 'string' &&
            value.startsWith('in-progress:torn:')
          ) {
            failTornWrite = false;
            throw new Error('torn write failed');
          }
          values.set(key, value);
          if (key === REMOTE_MCP_STORAGE_KEY && !foreignCommitted) {
            foreignCommitted = true;
            values.set(REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: foreignTools } });
            values.set(REMOTE_MCP_REVISION_STORAGE_KEY, 'foreign-stable-revision');
          }
        },
      };

      await expect(
        updateRemoteMcpStore(storage, () => ({
          result: undefined,
          store: { servers: [{ ...savedServer, displayName: 'Stale writer' }] },
        }))
      ).rejects.toThrow('Remote MCP store was modified by another writer; retry the update.');
      expect(values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).toBe('foreign-stable-revision');

      const recovered = await loadRemoteMcpStoreSnapshot(storage);
      expect(recovered.revision).toBeTruthy();
      expect(recovered.revision).not.toBe('foreign-stable-revision');
      expect(recovered.store.servers).toStrictEqual([savedServer]);
      expect(values.get(REMOTE_MCP_STORAGE_KEY)).toStrictEqual({ servers: [savedServerRecord] });
      expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
        tools: { [savedServer.id]: savedServer.cachedTools },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('journals known-good values before rollback restores start', async () => {
    const values = new Map<string, unknown>([
      [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
      [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
    ]);
    let serverWriteFailed = false;
    let sawJournalBeforeRestore = false;
    const storage: RemoteMcpStorageArea = {
      getItem: key => values.get(key),
      setItem: (key, value) => {
        if (key === REMOTE_MCP_STORAGE_KEY && !serverWriteFailed) {
          serverWriteFailed = true;
          throw new Error('server write failed');
        }
        if (key === REMOTE_MCP_TOOLS_STORAGE_KEY && serverWriteFailed) {
          const backup = values.get('local:kiloRemoteMcpBackup') as
            | { readonly entries?: readonly { readonly key: string }[] }
            | undefined;
          const entries = backup?.entries;
          if (
            entries === undefined ||
            entries.length !== 2 ||
            !entries.some(entry => entry.key === REMOTE_MCP_STORAGE_KEY) ||
            !entries.some(entry => entry.key === REMOTE_MCP_TOOLS_STORAGE_KEY)
          ) {
            throw new Error('rollback journal missing before restore');
          }
          sawJournalBeforeRestore = true;
        }
        values.set(key, value);
      },
    };

    await expect(
      updateRemoteMcpStore(storage, store => ({
        result: undefined,
        store: { servers: store.servers.map(server => ({ ...server, cachedTools: [] })) },
      }))
    ).rejects.toThrow('server write failed');
    expect(sawJournalBeforeRestore).toBe(true);
    expect(values.get(REMOTE_MCP_STORAGE_KEY)).toStrictEqual({ servers: [savedServerRecord] });
    expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
      tools: { [savedServer.id]: savedServer.cachedTools },
    });
  });

  it('writes a torn journal when a rollback verification read fails transiently', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {});
    try {
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      let serverWriteFailed = false;
      let failVerifyRead = false;
      const storage: RemoteMcpStorageArea = {
        getItem: key => {
          if (key === REMOTE_MCP_REVISION_STORAGE_KEY && failVerifyRead) {
            failVerifyRead = false;
            throw new Error('transient verify read failed');
          }
          return values.get(key);
        },
        setItem: (key, value) => {
          if (key === REMOTE_MCP_STORAGE_KEY && !serverWriteFailed) {
            serverWriteFailed = true;
            throw new Error('server write failed');
          }
          values.set(key, value);
          if (key === REMOTE_MCP_TOOLS_STORAGE_KEY && serverWriteFailed) {
            failVerifyRead = true;
          }
        },
      };

      await expect(
        updateRemoteMcpStore(storage, store => ({
          result: undefined,
          store: { servers: store.servers.map(server => ({ ...server, cachedTools: [] })) },
        }))
      ).rejects.toThrow('server write failed');
      const torn = String(values.get(REMOTE_MCP_REVISION_STORAGE_KEY));
      expect(torn.startsWith('in-progress:torn:')).toBe(true);

      await vi.advanceTimersByTimeAsync(3000);
      const recovered = await loadRemoteMcpStoreSnapshot(storage);
      expect(recovered.store.servers).toStrictEqual([savedServer]);
      expect(values.get(REMOTE_MCP_STORAGE_KEY)).toStrictEqual({ servers: [savedServerRecord] });
      expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
        tools: { [savedServer.id]: savedServer.cachedTools },
      });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('does not overwrite a foreign recovery journal after losing ownership', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {});
    try {
      const staleTorn = `in-progress:torn:${crypto.randomUUID()}:${Date.now() - 60_000}`;
      const foreignTorn = `in-progress:torn:${crypto.randomUUID()}:${Date.now()}`;
      const staleBackup = {
        entries: [
          { hasValue: true, key: REMOTE_MCP_STORAGE_KEY, value: { servers: [savedServerRecord] } },
          {
            hasValue: true,
            key: REMOTE_MCP_TOOLS_STORAGE_KEY,
            value: { tools: { [savedServer.id]: savedServer.cachedTools } },
          },
        ],
        sentinel: staleTorn,
      };
      const foreignBackup = {
        entries: [
          { hasValue: true, key: REMOTE_MCP_STORAGE_KEY, value: { servers: [savedServerRecord] } },
          {
            hasValue: true,
            key: REMOTE_MCP_TOOLS_STORAGE_KEY,
            value: { tools: { [savedServer.id]: savedServer.cachedTools } },
          },
        ],
        sentinel: foreignTorn,
      };
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
        [REMOTE_MCP_REVISION_STORAGE_KEY, staleTorn],
        ['local:kiloRemoteMcpBackup', staleBackup],
      ]);
      let backupReads = 0;
      const storage: RemoteMcpStorageArea = {
        getItem: key => {
          const value = values.get(key);
          if (key === 'local:kiloRemoteMcpBackup') {
            backupReads += 1;
            if (backupReads === 2) {
              values.set(REMOTE_MCP_REVISION_STORAGE_KEY, foreignTorn);
              values.set('local:kiloRemoteMcpBackup', foreignBackup);
            }
          }
          return value;
        },
        setItem: (key, value) => {
          values.set(key, value);
        },
      };

      const snapshot = Promise.allSettled([loadRemoteMcpStoreSnapshot(storage)]);
      await vi.advanceTimersByTimeAsync(400);
      const [result] = await snapshot;
      expect(result).toMatchObject({ status: 'rejected' });
      expect(values.get('local:kiloRemoteMcpBackup')).toStrictEqual(foreignBackup);
      expect(values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).toBe(foreignTorn);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('retries instead of accepting a stable snapshot when matching journal recovery fails', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {});
    try {
      const stableRevision = crypto.randomUUID();
      const journal = {
        entries: [
          { hasValue: true, key: REMOTE_MCP_STORAGE_KEY, value: { servers: [savedServerRecord] } },
          {
            hasValue: true,
            key: REMOTE_MCP_TOOLS_STORAGE_KEY,
            value: { tools: { [savedServer.id]: savedServer.cachedTools } },
          },
        ],
        sentinel: stableRevision,
      };
      const values = new Map<string, unknown>([
        [
          REMOTE_MCP_STORAGE_KEY,
          { servers: [{ ...savedServerRecord, displayName: 'Mixed payload' }] },
        ],
        [
          REMOTE_MCP_TOOLS_STORAGE_KEY,
          {
            tools: {
              [savedServer.id]: [{ description: 'Foreign tool', inputSchema: {}, name: 'foreign' }],
            },
          },
        ],
        [REMOTE_MCP_REVISION_STORAGE_KEY, stableRevision],
      ]);
      let backupReads = 0;
      const storage: RemoteMcpStorageArea = {
        getItem: key => {
          if (key === 'local:kiloRemoteMcpBackup') {
            backupReads += 1;
            // The matching-journal check sees it, then recovery loses the journal read.
            return backupReads % 2 === 1 ? journal : undefined;
          }
          return values.get(key);
        },
        setItem: (key, value) => {
          values.set(key, value);
        },
      };

      const snapshot = Promise.allSettled([loadRemoteMcpStoreSnapshot(storage)]);
      await vi.advanceTimersByTimeAsync(1000);
      const [result] = await snapshot;
      expect(result).toMatchObject({
        reason: { message: 'Remote MCP store changed while loading.' },
        status: 'rejected',
      });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('keeps a foreign journal when it replaces the recovery journal before the claim swap', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {});
    try {
      const staleTorn = `in-progress:torn:${crypto.randomUUID()}:${Date.now() - 60_000}`;
      const foreignTorn = `in-progress:torn:${crypto.randomUUID()}:${Date.now()}`;
      const staleBackup = {
        entries: [
          { hasValue: true, key: REMOTE_MCP_STORAGE_KEY, value: { servers: [savedServerRecord] } },
          {
            hasValue: true,
            key: REMOTE_MCP_TOOLS_STORAGE_KEY,
            value: { tools: { [savedServer.id]: savedServer.cachedTools } },
          },
        ],
        sentinel: staleTorn,
      };
      const foreignBackup = {
        entries: [
          { hasValue: true, key: REMOTE_MCP_STORAGE_KEY, value: { servers: [savedServerRecord] } },
          {
            hasValue: true,
            key: REMOTE_MCP_TOOLS_STORAGE_KEY,
            value: { tools: { [savedServer.id]: savedServer.cachedTools } },
          },
        ],
        sentinel: foreignTorn,
      };
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
        [REMOTE_MCP_REVISION_STORAGE_KEY, staleTorn],
        ['local:kiloRemoteMcpBackup', staleBackup],
      ]);
      let revisionReads = 0;
      const storage: RemoteMcpStorageArea = {
        getItem: key => {
          const value = values.get(key);
          if (key === REMOTE_MCP_REVISION_STORAGE_KEY) {
            revisionReads += 1;
            if (revisionReads === 4) {
              values.set(REMOTE_MCP_REVISION_STORAGE_KEY, foreignTorn);
              values.set('local:kiloRemoteMcpBackup', foreignBackup);
            }
          }
          return value;
        },
        setItem: (key, value) => {
          values.set(key, value);
        },
      };

      const snapshot = Promise.allSettled([loadRemoteMcpStoreSnapshot(storage)]);
      await vi.advanceTimersByTimeAsync(1000);
      const [result] = await snapshot;
      expect(result).toMatchObject({ status: 'rejected' });
      expect(values.get('local:kiloRemoteMcpBackup')).toStrictEqual(foreignBackup);
      expect(values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).toBe(foreignTorn);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('does not overwrite a foreign journal when rollback cannot read its sentinel', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {});
    try {
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      const foreignTorn = `in-progress:torn:${crypto.randomUUID()}:${Date.now()}`;
      const foreignBackup = {
        entries: [
          { hasValue: true, key: REMOTE_MCP_STORAGE_KEY, value: { servers: [savedServerRecord] } },
          {
            hasValue: true,
            key: REMOTE_MCP_TOOLS_STORAGE_KEY,
            value: { tools: { [savedServer.id]: savedServer.cachedTools } },
          },
        ],
        sentinel: foreignTorn,
      };
      let serverWriteFailed = false;
      let injected = false;
      const storage: RemoteMcpStorageArea = {
        getItem: key => {
          if (key === REMOTE_MCP_REVISION_STORAGE_KEY && serverWriteFailed && !injected) {
            injected = true;
            values.set('local:kiloRemoteMcpBackup', foreignBackup);
            values.set(REMOTE_MCP_REVISION_STORAGE_KEY, foreignTorn);
            throw new Error('sentinel read failed');
          }
          return values.get(key);
        },
        setItem: (key, value) => {
          if (key === REMOTE_MCP_STORAGE_KEY) {
            serverWriteFailed = true;
            throw new Error('server write failed');
          }
          values.set(key, value);
        },
      };

      await expect(
        updateRemoteMcpStore(storage, store => ({
          result: undefined,
          store: { servers: store.servers.map(server => ({ ...server, cachedTools: [] })) },
        }))
      ).rejects.toThrow('server write failed');
      expect(values.get('local:kiloRemoteMcpBackup')).toStrictEqual(foreignBackup);
      expect(values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).toBe(foreignTorn);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('preserves filtered servers when an OAuth rollback restores the unfiltered payload', async () => {
    const oauthRecord = { ...savedServerRecord, auth: { type: 'oauth' as const } };
    const otherServer = {
      ...oauthRecord,
      id: 'server-2',
      slug: 'other',
      url: 'https://other.example/mcp',
    };
    const values = new Map<string, unknown>([
      [REMOTE_MCP_STORAGE_KEY, { servers: [oauthRecord, otherServer] }],
      [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
    ]);
    let failFinalize = true;
    const base: RemoteMcpStorageArea = {
      getItem: key => values.get(key),
      setItem: (key, value) => {
        if (
          key === REMOTE_MCP_REVISION_STORAGE_KEY &&
          failFinalize &&
          typeof value === 'string' &&
          !value.startsWith('in-progress')
        ) {
          failFinalize = false;
          throw new Error('finalize failed');
        }
        values.set(key, value);
      },
    };
    const filtered: RemoteMcpStorageArea = {
      getItem: key =>
        key === REMOTE_MCP_STORAGE_KEY
          ? withoutRemoteMcpServerIf(values.get(key), 'server-2', () => true)
          : values.get(key),
      recoveryArea: base,
      setItem: (key, value) => base.setItem(key, value),
    };

    await expect(
      updateRemoteMcpOAuthState(filtered, savedServer.id, {
        tokens: { access_token: 'oauth-token', token_type: 'Bearer' },
      })
    ).rejects.toThrow('finalize failed');
    const stored = values.get(REMOTE_MCP_STORAGE_KEY) as {
      readonly servers: readonly {
        readonly auth: { readonly type: string };
        readonly id: string;
      }[];
    };
    expect(stored.servers.map(server => server.id)).toStrictEqual(['server-1', 'server-2']);
    expect(stored.servers.map(server => server.auth)).toStrictEqual([
      { type: 'oauth' },
      { type: 'oauth' },
    ]);
  });

  it('does not let a stale payload write replace an active torn recovery journal', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {});
    try {
      const foreignTools = [{ description: 'Foreign tool', inputSchema: {}, name: 'foreign' }];
      const foreignServerRecord = { ...savedServerRecord, displayName: 'Foreign known-good' };
      const foreignTorn = `in-progress:torn:${crypto.randomUUID()}:${Date.now() - 60_000}`;
      const foreignBackup = {
        entries: [
          {
            hasValue: true,
            key: REMOTE_MCP_STORAGE_KEY,
            value: { servers: [foreignServerRecord] },
          },
          {
            hasValue: true,
            key: REMOTE_MCP_TOOLS_STORAGE_KEY,
            value: { tools: { [savedServer.id]: foreignTools } },
          },
        ],
        sentinel: foreignTorn,
      };
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      let foreignInstalled = false;
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          values.set(key, value);
          if (key === REMOTE_MCP_STORAGE_KEY && !foreignInstalled) {
            foreignInstalled = true;
            values.set('local:kiloRemoteMcpBackup', foreignBackup);
            values.set(REMOTE_MCP_REVISION_STORAGE_KEY, foreignTorn);
          }
        },
      };

      await expect(
        updateRemoteMcpStore(storage, () => ({
          result: undefined,
          store: { servers: [{ ...savedServer, displayName: 'Stale writer' }] },
        }))
      ).rejects.toThrow('Remote MCP store was modified by another writer; retry the update.');
      expect(values.get('local:kiloRemoteMcpBackup')).toStrictEqual(foreignBackup);

      await vi.advanceTimersByTimeAsync(3000);
      const recovered = await loadRemoteMcpStoreSnapshot(storage);
      expect(recovered.store.servers[0]?.displayName).toBe('Foreign known-good');
      expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
        tools: { [savedServer.id]: foreignTools },
      });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('does not publish or return a recovered snapshot after the account scope changes', async () => {
    const serverKey = `${REMOTE_MCP_STORAGE_KEY}:account-a`;
    const toolsKey = `${REMOTE_MCP_TOOLS_STORAGE_KEY}:account-a`;
    const revisionKey = `${REMOTE_MCP_REVISION_STORAGE_KEY}:account-a`;
    const values = new Map<string, unknown>([
      [serverKey, { servers: [savedServerRecord] }],
      [toolsKey, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      [revisionKey, `in-progress:${crypto.randomUUID()}:${Date.now() - 60_000}`],
    ]);
    let switched = false;
    const storage: RemoteMcpStorageArea = {
      getItem: key => values.get(key),
      setItem: (key, value) => {
        values.set(key, value);
        if (key === toolsKey && !switched) {
          switched = true;
          setAccountScope('account-b');
        }
      },
    };

    setAccountScope('account-a');
    try {
      await expect(loadRemoteMcpStoreSnapshot(storage)).resolves.toStrictEqual({
        revision: undefined,
        store: { servers: [] },
      });
      expect(values.get(serverKey)).toStrictEqual({ servers: [savedServerRecord] });
      expect(values.get(toolsKey)).toStrictEqual({
        tools: { [savedServer.id]: savedServer.cachedTools },
      });
    } finally {
      setAccountScope(null);
    }
  });

  it('does not rewrite cached tools for undefined properties that storage omits', async () => {
    const values = new Map<string, unknown>([
      [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
      [
        REMOTE_MCP_TOOLS_STORAGE_KEY,
        { tools: { [savedServer.id]: [{ inputSchema: { type: 'object' }, name: 'tool' }] } },
      ],
    ]);
    const writes: string[] = [];
    const storage: RemoteMcpStorageArea = {
      getItem: key => values.get(key),
      setItem: (key, value) => {
        writes.push(key);
        values.set(key, value);
      },
    };

    await updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: {
        servers: [
          {
            ...savedServer,
            cachedTools: [
              {
                inputSchema: { optional: undefined, type: 'object' } as Record<string, unknown>,
                name: 'tool',
              },
            ],
            status: 'needs_auth',
          },
        ],
      },
    }));
    expect(writes).toStrictEqual([
      REMOTE_MCP_REVISION_STORAGE_KEY,
      REMOTE_MCP_STORAGE_KEY,
      REMOTE_MCP_REVISION_STORAGE_KEY,
    ]);
  });

  it('keeps a reconfigured server hidden from a connect view during stale recovery', async () => {
    const otherServer = {
      ...savedServerRecord,
      id: 'server-2',
      slug: 'other',
      url: 'https://other.example/mcp',
    };
    const values = new Map<string, unknown>([
      [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord, otherServer] }],
      [
        REMOTE_MCP_TOOLS_STORAGE_KEY,
        {
          tools: {
            [savedServer.id]: savedServer.cachedTools,
            'server-2': [],
          },
        },
      ],
      [
        REMOTE_MCP_REVISION_STORAGE_KEY,
        `in-progress:${crypto.randomUUID()}:${Date.now() - 60_000}`,
      ],
    ]);
    const base: RemoteMcpStorageArea = {
      getItem: key => values.get(key),
      setItem: (key, value) => {
        values.set(key, value);
      },
    };
    const serverKey = REMOTE_MCP_STORAGE_KEY;
    const filtered: RemoteMcpStorageArea = {
      getItem: async key => {
        const value = await base.getItem(key);
        return key === serverKey
          ? withoutRemoteMcpServerIf(value, savedServer.id, () => true)
          : value;
      },
      recoveryArea: base,
      setItem: (key, value) => base.setItem(key, value),
    };

    await expect(
      updateRemoteMcpOAuthState(filtered, savedServer.id, {
        tokens: { access_token: 'oauth-token', token_type: 'Bearer' },
      })
    ).resolves.toStrictEqual({ result: undefined, status: 'applied' });
    expect(
      (
        values.get(REMOTE_MCP_STORAGE_KEY) as { readonly servers: readonly { id: string }[] }
      ).servers.map(server => server.id)
    ).toStrictEqual(['server-1', 'server-2']);
    expect(String(values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).startsWith('in-progress')).toBe(
      false
    );
  });

  it('returns null when the caller aborts while a snapshot read is in flight', async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<unknown>();
    let gated = false;
    const storage: RemoteMcpStorageArea = {
      getItem: key => {
        if (!gated && key === REMOTE_MCP_REVISION_STORAGE_KEY) {
          gated = true;
          started.resolve();
          return gate.promise;
        }
        return undefined;
      },
      setItem: () => {},
    };
    const abort = new AbortController();
    const pending = loadRemoteMcpSnapshotWithRetry(storage, abort.signal);
    await started.promise;
    abort.abort();
    gate.resolve('stable-revision');
    await expect(pending).resolves.toBeNull();
  });

  it('invalidates a stable revision when a stale payload write lands after another writer commits', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {});
    try {
      const foreignTools = [{ description: 'Foreign tool', inputSchema: {}, name: 'foreign' }];
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      let foreignCommitted = false;
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          values.set(key, value);
          if (key === REMOTE_MCP_STORAGE_KEY && !foreignCommitted) {
            foreignCommitted = true;
            // Another writer committed a coherent pair around our stale server write.
            values.set(REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: foreignTools } });
            values.set(REMOTE_MCP_REVISION_STORAGE_KEY, 'foreign-stable-revision');
          }
        },
      };

      await expect(
        updateRemoteMcpStore(storage, () => ({
          result: undefined,
          store: { servers: [{ ...savedServer, displayName: 'Stale writer' }] },
        }))
      ).rejects.toThrow('Remote MCP store was modified by another writer; retry the update.');
      const revision = String(values.get(REMOTE_MCP_REVISION_STORAGE_KEY));
      expect(revision.startsWith('in-progress:torn:')).toBe(true);

      await vi.advanceTimersByTimeAsync(3000);
      const recovered = await loadRemoteMcpStoreSnapshot(storage);
      // Recovery restores the full known-good pair instead of mixing old servers with foreign tools.
      expect(recovered.store.servers).toStrictEqual([savedServer]);
      expect(values.get(REMOTE_MCP_STORAGE_KEY)).toStrictEqual({ servers: [savedServerRecord] });
      expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
        tools: { [savedServer.id]: savedServer.cachedTools },
      });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('leaves a stable revision intact when another writer already replaced our stale payload', async () => {
    vi.stubGlobal('navigator', {});
    try {
      const foreignServer = { ...savedServerRecord, displayName: 'Foreign writer' };
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      let foreignCommitted = false;
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          values.set(key, value);
          if (key === REMOTE_MCP_STORAGE_KEY && !foreignCommitted) {
            foreignCommitted = true;
            values.set(REMOTE_MCP_STORAGE_KEY, { servers: [foreignServer] });
            values.set(REMOTE_MCP_REVISION_STORAGE_KEY, 'foreign-stable-revision');
          }
        },
      };

      await expect(
        updateRemoteMcpStore(storage, () => ({
          result: undefined,
          store: { servers: [{ ...savedServer, displayName: 'Stale writer' }] },
        }))
      ).rejects.toThrow('Remote MCP store was modified by another writer; retry the update.');
      expect(values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).toBe('foreign-stable-revision');
      expect(values.get(REMOTE_MCP_STORAGE_KEY)).toStrictEqual({ servers: [foreignServer] });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects torn sentinels with missing or mismatched recovery journals instead of rolling back unrelated writes', async () => {
    vi.useFakeTimers();
    try {
      const staleTorn = `in-progress:torn:${crypto.randomUUID()}:${Date.now() - 60_000}`;
      const newerServerRecord = { ...savedServerRecord, displayName: 'Newer committed server' };
      const cases: readonly (readonly [string, Map<string, unknown>])[] = [
        [
          'missing journal',
          new Map<string, unknown>([
            [REMOTE_MCP_STORAGE_KEY, { servers: [newerServerRecord] }],
            [
              REMOTE_MCP_TOOLS_STORAGE_KEY,
              { tools: { [savedServer.id]: savedServer.cachedTools } },
            ],
            [REMOTE_MCP_REVISION_STORAGE_KEY, staleTorn],
          ]),
        ],
        [
          'journal for an older torn sentinel',
          new Map<string, unknown>([
            [REMOTE_MCP_STORAGE_KEY, { servers: [newerServerRecord] }],
            [
              REMOTE_MCP_TOOLS_STORAGE_KEY,
              { tools: { [savedServer.id]: savedServer.cachedTools } },
            ],
            [REMOTE_MCP_REVISION_STORAGE_KEY, staleTorn],
            [
              'local:kiloRemoteMcpBackup',
              {
                entries: [
                  {
                    hasValue: true,
                    key: REMOTE_MCP_STORAGE_KEY,
                    value: { servers: [savedServerRecord] },
                  },
                ],
                sentinel: `in-progress:torn:${crypto.randomUUID()}:${Date.now() - 90_000}`,
              },
            ],
          ]),
        ],
      ];
      for (const [, values] of cases) {
        const storage: RemoteMcpStorageArea = {
          getItem: key => values.get(key),
          setItem: (key, value) => {
            values.set(key, value);
          },
        };
        const snapshot = Promise.allSettled([loadRemoteMcpStoreSnapshot(storage)]);
        // eslint-disable-next-line no-await-in-loop -- each case rejects independently
        await vi.advanceTimersByTimeAsync(400);
        // eslint-disable-next-line no-await-in-loop -- each case rejects independently
        const [result] = await snapshot;
        expect(result).toMatchObject({
          reason: { message: 'Remote MCP store changed while loading.' },
          status: 'rejected',
        });
        expect(values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).toBe(staleTorn);
        expect(values.get(REMOTE_MCP_STORAGE_KEY)).toStrictEqual({ servers: [newerServerRecord] });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers a stale status write by discarding cached tools instead of bricking the store', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {});
    try {
      const foreignTools = [{ description: 'Foreign tool', inputSchema: {}, name: 'foreign' }];
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [{ ...savedServerRecord, auth: { type: 'none' } }] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      let foreignCommitted = false;
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          values.set(key, value);
          if (key === REMOTE_MCP_STORAGE_KEY && !foreignCommitted) {
            foreignCommitted = true;
            values.set(REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: foreignTools } });
            values.set(REMOTE_MCP_REVISION_STORAGE_KEY, 'foreign-stable-revision');
          }
        },
      };

      await expect(
        updateRemoteMcpServerStatus(storage, savedServer.id, { status: 'needs_auth' })
      ).rejects.toThrow('Remote MCP store was modified by another writer; retry the update.');
      const torn = String(values.get(REMOTE_MCP_REVISION_STORAGE_KEY));
      expect(torn.startsWith('in-progress:torn:')).toBe(true);

      await vi.advanceTimersByTimeAsync(3000);
      const recovered = await loadRemoteMcpStoreSnapshot(storage);
      expect(recovered.revision).toBeTruthy();
      expect(recovered.revision).not.toBe(torn);
      expect(recovered.store.servers).toHaveLength(1);
      expect(recovered.store.servers[0]?.auth).toStrictEqual({ type: 'none' });
      expect(recovered.store.servers[0]?.status).toBe('needs_auth');
      expect(recovered.store.servers[0]?.cachedTools).toStrictEqual([]);
      expect(values.get(REMOTE_MCP_STORAGE_KEY)).toStrictEqual({
        servers: [{ ...savedServerRecord, auth: { type: 'none' }, status: 'needs_auth' }],
      });
      expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('repairs a stable revision after an OAuth-only lost write could not publish its torn marker', async () => {
    vi.stubGlobal('navigator', {});
    try {
      const oauthRecord = {
        ...savedServerRecord,
        auth: {
          oauth: { tokens: { access_token: 'old-token', token_type: 'Bearer' } },
          type: 'oauth' as const,
        },
      };
      const foreignTools = [{ description: 'Foreign tool', inputSchema: {}, name: 'foreign' }];
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [oauthRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      let foreignCommitted = false;
      let failTornWrite = true;
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          if (
            key === REMOTE_MCP_REVISION_STORAGE_KEY &&
            failTornWrite &&
            typeof value === 'string' &&
            value.startsWith('in-progress:torn:')
          ) {
            failTornWrite = false;
            throw new Error('torn write failed');
          }
          values.set(key, value);
          if (key === REMOTE_MCP_STORAGE_KEY && !foreignCommitted) {
            foreignCommitted = true;
            values.set(REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: foreignTools } });
            values.set(REMOTE_MCP_REVISION_STORAGE_KEY, 'foreign-stable-revision');
          }
        },
      };

      await expect(
        updateRemoteMcpOAuthState(storage, savedServer.id, {
          tokens: { access_token: 'new-token', token_type: 'Bearer' },
        })
      ).rejects.toThrow('Remote MCP store was modified by another writer; retry the update.');
      expect(values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).toBe('foreign-stable-revision');

      const recovered = await loadRemoteMcpStoreSnapshot(storage);
      expect(recovered.revision).toBeTruthy();
      expect(recovered.revision).not.toBe('foreign-stable-revision');
      expect(recovered.store.servers).toHaveLength(1);
      expect(recovered.store.servers[0]?.auth).toStrictEqual({
        oauth: { tokens: { access_token: 'new-token', token_type: 'Bearer' } },
        type: 'oauth',
      });
      expect(recovered.store.servers[0]?.cachedTools).toStrictEqual([]);
      expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('cancels a snapshot waiting for a web lock without running recovery writes', async () => {
    const values = new Map<string, unknown>([
      [
        REMOTE_MCP_REVISION_STORAGE_KEY,
        `in-progress:${crypto.randomUUID()}:${Date.now() - 60_000}`,
      ],
    ]);
    const writes: string[] = [];
    const waiting = Promise.withResolvers<void>();
    let workStarted = false;
    vi.stubGlobal('navigator', {
      locks: {
        request: (
          _name: string,
          optionsOrWork: { readonly signal?: AbortSignal } | (() => Promise<unknown>),
          maybeWork?: () => Promise<unknown>
        ) => {
          const options = typeof optionsOrWork === 'function' ? undefined : optionsOrWork;
          const work = typeof optionsOrWork === 'function' ? optionsOrWork : maybeWork;
          waiting.resolve();
          const { promise, resolve, reject } = Promise.withResolvers<unknown>();
          const signal = options?.signal;
          if (signal === undefined) {
            workStarted = true;
            resolve(work?.());
            return promise;
          }
          const abort = (): void => {
            reject(new DOMException('Aborted', 'AbortError'));
          };
          if (signal.aborted) {
            abort();
            return promise;
          }
          signal.addEventListener('abort', abort, { once: true });
          return promise;
        },
      },
    });
    try {
      const abort = new AbortController();
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          writes.push(key);
          values.set(key, value);
        },
      };
      const pending = loadRemoteMcpSnapshotWithRetry(storage, abort.signal);
      await waiting.promise;
      abort.abort();
      await expect(pending).resolves.toBeNull();
      expect(workStarted).toBe(false);
      expect(writes).toStrictEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects a direct snapshot read aborted while payload loading is in flight', async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<unknown>();
    let gated = false;
    const storage: RemoteMcpStorageArea = {
      getItem: key => {
        if (!gated && key === REMOTE_MCP_TOOLS_STORAGE_KEY) {
          gated = true;
          started.resolve();
          return gate.promise;
        }
        return undefined;
      },
      setItem: () => {},
    };
    const abort = new AbortController();
    const pending = loadRemoteMcpStoreSnapshot(storage, abort.signal);
    await started.promise;
    abort.abort();
    gate.resolve(undefined);
    await expect(pending).rejects.toThrow('Remote MCP store changed while loading.');
  });

  it('recovers a stale in-progress sentinel into one coherent snapshot', async () => {
    const storage = createStorage();
    storage.values.set(REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] });
    storage.values.set(REMOTE_MCP_TOOLS_STORAGE_KEY, {
      tools: { [savedServer.id]: savedServer.cachedTools },
    });
    storage.values.set(REMOTE_MCP_REVISION_STORAGE_KEY, 'in-progress');

    const snapshot = await loadRemoteMcpStoreSnapshot(storage);
    expect(snapshot.revision).toBeTruthy();
    expect(snapshot.revision).not.toBe('in-progress');
    expect(snapshot.store.servers).toStrictEqual([savedServer]);
    expect(storage.values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).toBe(snapshot.revision);
    await expect(loadRemoteMcpStoreSnapshot(storage)).resolves.toStrictEqual(snapshot);

    storage.values.set(REMOTE_MCP_STORAGE_KEY, {
      servers: [{ ...savedServerRecord, displayName: 'After stale crash' }],
    });
    storage.values.set(
      REMOTE_MCP_REVISION_STORAGE_KEY,
      `in-progress:${crypto.randomUUID()}:${Date.now() - 60_000}`
    );
    const recovered = await loadRemoteMcpStoreSnapshot(storage);
    expect(recovered.revision).not.toBe(snapshot.revision);
    expect(recovered.store.servers[0]?.displayName).toBe('After stale crash');
  });

  it('does not let a writer finalize a payload another writer claimed without Web Locks', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {});
    try {
      const values = new Map<string, unknown>([
        [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
        [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      ]);
      const foreignSentinel = `in-progress:${crypto.randomUUID()}:${Date.now()}`;
      let claimed = false;
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          values.set(key, value);
          if (key === REMOTE_MCP_STORAGE_KEY && !claimed) {
            claimed = true;
            // Another document claims the sentinel while this writer is writing its payload.
            values.set(REMOTE_MCP_REVISION_STORAGE_KEY, foreignSentinel);
          }
        },
      };

      await expect(
        updateRemoteMcpStore(storage, () => ({
          result: undefined,
          store: { servers: [{ ...savedServer, displayName: 'Stale writer' }] },
        }))
      ).rejects.toThrow('Remote MCP store was modified by another writer; retry the update.');
      const torn = String(values.get(REMOTE_MCP_REVISION_STORAGE_KEY));
      expect(torn.startsWith('in-progress:torn:')).toBe(true);

      await vi.advanceTimersByTimeAsync(3000);
      const recovered = await loadRemoteMcpStoreSnapshot(storage);
      expect(recovered.store.servers).toStrictEqual([savedServer]);
      expect(values.get(REMOTE_MCP_STORAGE_KEY)).toStrictEqual({ servers: [savedServerRecord] });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('recovers a stale sentinel before an OAuth or status update instead of clobbering it', async () => {
    const values = new Map<string, unknown>([
      [REMOTE_MCP_STORAGE_KEY, { servers: [{ ...savedServer, auth: { type: 'none' } }] }],
      [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
      [
        REMOTE_MCP_REVISION_STORAGE_KEY,
        `in-progress:${crypto.randomUUID()}:${Date.now() - 60_000}`,
      ],
    ]);
    const storage: RemoteMcpStorageArea = {
      getItem: key => values.get(key),
      setItem: (key, value) => {
        values.set(key, value);
      },
    };

    await expect(
      updateRemoteMcpServerStatus(storage, savedServer.id, { status: 'needs_auth' })
    ).resolves.toStrictEqual({ result: undefined, status: 'applied' });
    expect(values.get(REMOTE_MCP_REVISION_STORAGE_KEY)).not.toContain('in-progress');
    expect(
      (values.get(REMOTE_MCP_STORAGE_KEY) as { readonly servers: readonly unknown[] }).servers[0]
    ).toMatchObject({ status: 'needs_auth' });
    expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
      tools: { [savedServer.id]: savedServer.cachedTools },
    });
  });

  it('propagates a non-contention error from the snapshot retry helper', async () => {
    const storage: RemoteMcpStorageArea = {
      getItem: () => {
        throw new Error('read failed');
      },
      setItem: () => {},
    };
    const abort = new AbortController();
    await expect(loadRemoteMcpSnapshotWithRetry(storage, abort.signal)).rejects.toThrow(
      'read failed'
    );
  });

  it('retries a contended snapshot after backoff and clears the timer on abort', async () => {
    vi.useFakeTimers();
    try {
      const sentinel = `in-progress:${crypto.randomUUID()}:${Date.now()}`;
      const values = new Map<string, unknown>([[REMOTE_MCP_REVISION_STORAGE_KEY, sentinel]]);
      const storage: RemoteMcpStorageArea = {
        getItem: key => values.get(key),
        setItem: (key, value) => {
          values.set(key, value);
        },
      };
      const abort = new AbortController();
      const pending = loadRemoteMcpSnapshotWithRetry(storage, abort.signal);

      await vi.advanceTimersByTimeAsync(375);
      expect(vi.getTimerCount()).toBe(1);
      abort.abort();
      await expect(pending).resolves.toBeNull();
      expect(vi.getTimerCount()).toBe(0);

      let revisionReads = 0;
      const retryValues = new Map<string, unknown>();
      const retryStorage: RemoteMcpStorageArea = {
        getItem: key => {
          if (key !== REMOTE_MCP_REVISION_STORAGE_KEY) {
            return retryValues.get(key);
          }
          revisionReads += 1;
          return revisionReads <= 5 ? sentinel : 'rev-after-contention';
        },
        setItem: (key, value) => {
          retryValues.set(key, value);
        },
      };
      const retryAbort = new AbortController();
      const retried = loadRemoteMcpSnapshotWithRetry(retryStorage, retryAbort.signal);
      await vi.advanceTimersByTimeAsync(375);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      await expect(retried).resolves.toStrictEqual({
        revision: 'rev-after-contention',
        store: { servers: [] },
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores cached tools when switching auth to OAuth fails to save the server', async () => {
    const values = new Map<string, unknown>([
      [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
      [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
    ]);
    const storage: RemoteMcpStorageArea = {
      getItem: key => values.get(key),
      setItem: (key, value) => {
        if (key === REMOTE_MCP_STORAGE_KEY) {
          throw new Error('server write failed');
        }
        values.set(key, value);
      },
    };

    await expect(
      updateRemoteMcpOAuthState(storage, savedServer.id, {
        tokens: { access_token: 'oauth-token', token_type: 'Bearer' },
      })
    ).rejects.toThrow('server write failed');
    expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
      tools: { [savedServer.id]: savedServer.cachedTools },
    });
    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({ servers: [savedServer] });
  });

  it('keeps OAuth reads and writes isolated from the cached tools key', async () => {
    const values = new Map<string, unknown>([
      [
        REMOTE_MCP_STORAGE_KEY,
        {
          servers: [
            {
              allowInSafeMode: savedServer.allowInSafeMode,
              auth: { type: 'oauth' },
              displayName: savedServer.displayName,
              enabled: savedServer.enabled,
              id: savedServer.id,
              slug: savedServer.slug,
              status: savedServer.status,
              url: savedServer.url,
            },
          ],
        },
      ],
      [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
    ]);
    const accesses: string[] = [];
    let oauthOnly = true;
    const storage: RemoteMcpStorageArea = {
      getItem: key => {
        accesses.push(`get:${key}`);
        if (oauthOnly && key === REMOTE_MCP_TOOLS_STORAGE_KEY) {
          throw new Error('OAuth read must not touch cached tools.');
        }
        return values.get(key);
      },
      setItem: (key, value) => {
        accesses.push(`set:${key}`);
        if (oauthOnly && key === REMOTE_MCP_TOOLS_STORAGE_KEY) {
          throw new Error('OAuth write must not touch cached tools.');
        }
        values.set(key, value);
      },
    };

    await expect(loadRemoteMcpOAuthState(storage, savedServer.id)).resolves.toBeUndefined();
    const outcome = await updateRemoteMcpOAuthState(storage, savedServer.id, {
      tokens: { access_token: 'oauth-token', token_type: 'Bearer' },
    });

    expect(outcome).toStrictEqual({
      result: { tokens: { access_token: 'oauth-token', token_type: 'Bearer' } },
      status: 'applied',
    });
    expect(accesses).toStrictEqual([
      `get:${REMOTE_MCP_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_STORAGE_KEY}`,
      `set:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `set:${REMOTE_MCP_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `set:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
    ]);
    expect(
      (
        values.get(REMOTE_MCP_STORAGE_KEY) as {
          readonly servers: readonly Record<string, unknown>[];
        }
      ).servers[0]
    ).not.toHaveProperty('cachedTools');
    expect(values.get(REMOTE_MCP_TOOLS_STORAGE_KEY)).toStrictEqual({
      tools: { [savedServer.id]: savedServer.cachedTools },
    });
    await expect(loadRemoteMcpOAuthState(storage, savedServer.id)).resolves.toStrictEqual({
      tokens: { access_token: 'oauth-token', token_type: 'Bearer' },
    });
    oauthOnly = false;
    const loaded = await loadRemoteMcpStore(storage);
    expect(loaded.servers[0]?.cachedTools).toStrictEqual(savedServer.cachedTools);
  });

  it('stamps a revision for every persisted change and loads a matching snapshot', async () => {
    const storage = createStorage();
    await expect(loadRemoteMcpStoreRevision(storage)).resolves.toBeUndefined();
    await expect(loadRemoteMcpStoreSnapshot(storage)).resolves.toStrictEqual({
      revision: undefined,
      store: { servers: [] },
    });

    await updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: { servers: [savedServer] },
    }));
    const firstRevision = await loadRemoteMcpStoreRevision(storage);
    expect(firstRevision).toBeTruthy();
    await expect(loadRemoteMcpStoreSnapshot(storage)).resolves.toStrictEqual({
      revision: firstRevision,
      store: { servers: [savedServer] },
    });

    await updateRemoteMcpServerStatus(storage, savedServer.id, {
      lastError: 'needs auth',
      status: 'needs_auth',
    });
    const secondRevision = await loadRemoteMcpStoreRevision(storage);
    expect(secondRevision).toBeTruthy();
    expect(secondRevision).not.toBe(firstRevision);
    const snapshot = await loadRemoteMcpStoreSnapshot(storage);
    expect(snapshot.revision).toBe(secondRevision);
    expect(snapshot.store.servers[0]?.status).toBe('needs_auth');
  });

  it('rejects a snapshot observed mid-write instead of returning a torn payload and revision', async () => {
    const storage = createStorage();
    await updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: { servers: [savedServer] },
    }));

    const finalRevisionStarted = Promise.withResolvers<void>();
    const releaseFinalRevision = Promise.withResolvers<void>();
    let gated = false;
    const gatedStorage: RemoteMcpStorageArea = {
      getItem: key => storage.values.get(key),
      setItem: async (key, value) => {
        if (
          key === REMOTE_MCP_REVISION_STORAGE_KEY &&
          !(typeof value === 'string' && value.startsWith('in-progress')) &&
          !gated
        ) {
          gated = true;
          finalRevisionStarted.resolve();
          await releaseFinalRevision.promise;
        }
        storage.values.set(key, value);
      },
    };

    vi.resetModules();
    const writerModule = await import('./remote-mcp-storage');
    const writer = writerModule.updateRemoteMcpStore(gatedStorage, () => ({
      result: undefined,
      store: { servers: [{ ...savedServer, displayName: 'Updated' }] },
    }));
    await finalRevisionStarted.promise;

    // The payload is new while the revision still holds the owner-tagged in-progress sentinel.
    const sentinel = storage.values.get(REMOTE_MCP_REVISION_STORAGE_KEY);
    expect(sentinel).toBeTypeOf('string');
    expect(String(sentinel).startsWith('in-progress:')).toBe(true);
    await expect(loadRemoteMcpStoreSnapshot(gatedStorage)).rejects.toThrow(
      'Remote MCP store changed while loading.'
    );
    await expect(loadRemoteMcpStoreRevision(gatedStorage)).resolves.toBeUndefined();

    releaseFinalRevision.resolve();
    await expect(writer).resolves.toStrictEqual({ result: undefined, status: 'applied' });
    const snapshot = await loadRemoteMcpStoreSnapshot(gatedStorage);
    expect(snapshot.revision).toBeTruthy();
    expect(snapshot.store.servers[0]?.displayName).toBe('Updated');
  });

  it('rolls back the store when the revision write fails', async () => {
    const values = new Map<string, unknown>([
      [REMOTE_MCP_STORAGE_KEY, { servers: [savedServerRecord] }],
      [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: savedServer.cachedTools } }],
    ]);
    const storage: RemoteMcpStorageArea = {
      getItem: key => values.get(key),
      setItem: (key, value) => {
        if (key === REMOTE_MCP_REVISION_STORAGE_KEY) {
          throw new Error('revision write failed');
        }
        values.set(key, value);
      },
    };

    await expect(
      updateRemoteMcpStore(storage, () => ({
        result: undefined,
        store: { servers: [{ ...savedServer, displayName: 'Renamed' }] },
      }))
    ).rejects.toThrow('revision write failed');
    await expect(loadRemoteMcpStore(storage)).resolves.toStrictEqual({ servers: [savedServer] });
    expect(values.get(REMOTE_MCP_STORAGE_KEY)).toStrictEqual({ servers: [savedServerRecord] });
  });

  it('reports a mutation version for every persisted store change', async () => {
    const storage = createStorage();
    const beforeSave = remoteMcpStoreMutationVersion();
    await updateRemoteMcpStore(storage, () => ({
      result: undefined,
      store: { servers: [savedServer] },
    }));
    expect(remoteMcpStoreMutationVersion()).toBe(beforeSave + 1);

    const beforeOAuth = remoteMcpStoreMutationVersion();
    await updateRemoteMcpOAuthState(storage, savedServer.id, {
      tokens: { access_token: 'oauth-token', token_type: 'Bearer' },
    });
    expect(remoteMcpStoreMutationVersion()).toBe(beforeOAuth + 1);

    const beforeNoop = remoteMcpStoreMutationVersion();
    await updateRemoteMcpStore(storage, store => ({ result: undefined, store }));
    expect(remoteMcpStoreMutationVersion()).toBe(beforeNoop);

    const beforeUpdate = remoteMcpStoreMutationVersion();
    await updateRemoteMcpStore(storage, store => ({
      result: undefined,
      store: {
        servers: store.servers.map(server => ({ ...server, displayName: 'Renamed' })),
      },
    }));
    expect(remoteMcpStoreMutationVersion()).toBe(beforeUpdate + 1);
  });

  it('preserves legacy inline cached tools across an OAuth-only write', async () => {
    const storage = createStorage({ servers: [{ ...savedServer, auth: { type: 'oauth' } }] });

    await updateRemoteMcpOAuthState(storage, savedServer.id, {
      tokens: { access_token: 'oauth-token', token_type: 'Bearer' },
    });

    expect(storage.values.has(REMOTE_MCP_TOOLS_STORAGE_KEY)).toBe(false);
    const loaded = await loadRemoteMcpStore(storage);
    expect(loaded.servers[0]?.cachedTools).toStrictEqual(savedServer.cachedTools);
    expect(loaded.servers[0]?.auth).toStrictEqual({
      oauth: { tokens: { access_token: 'oauth-token', token_type: 'Bearer' } },
      type: 'oauth',
    });
  });

  it('updates server status without reading cached tools and preserves legacy inline tools', async () => {
    const values = new Map<string, unknown>([
      [REMOTE_MCP_STORAGE_KEY, { servers: [{ ...savedServer, auth: { type: 'none' } }] }],
      [REMOTE_MCP_TOOLS_STORAGE_KEY, { tools: { [savedServer.id]: [] } }],
    ]);
    const accesses: string[] = [];
    const storage: RemoteMcpStorageArea = {
      getItem: key => {
        accesses.push(`get:${key}`);
        return values.get(key);
      },
      setItem: (key, value) => {
        accesses.push(`set:${key}`);
        values.set(key, value);
      },
    };

    await expect(
      updateRemoteMcpServerStatus(storage, savedServer.id, {
        lastError: 'needs auth',
        status: 'needs_auth',
      })
    ).resolves.toStrictEqual({ result: undefined, status: 'applied' });
    expect(accesses).toStrictEqual([
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_STORAGE_KEY}`,
      `set:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `set:${REMOTE_MCP_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `set:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
    ]);
    expect(
      (
        values.get(REMOTE_MCP_STORAGE_KEY) as {
          readonly servers: readonly Record<string, unknown>[];
        }
      ).servers[0]?.['cachedTools']
    ).toStrictEqual(savedServer.cachedTools);

    await expect(
      updateRemoteMcpServerStatus(storage, savedServer.id, {
        lastError: 'needs auth',
        status: 'needs_auth',
      })
    ).resolves.toStrictEqual({ result: undefined, status: 'applied' });
    expect(accesses).toStrictEqual([
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_STORAGE_KEY}`,
      `set:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `set:${REMOTE_MCP_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `set:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_REVISION_STORAGE_KEY}`,
      `get:${REMOTE_MCP_STORAGE_KEY}`,
    ]);
  });

  it('bounds cached tool normalization to the per-server count without reading trailing entries', () => {
    const tools: unknown[] = [];
    for (let index = 0; index < MAX_CACHED_TOOLS_PER_SERVER; index += 1) {
      tools.push({ inputSchema: { type: 'object' }, name: `tool-${index}` });
    }
    Object.defineProperty(tools, MAX_CACHED_TOOLS_PER_SERVER, {
      enumerable: true,
      get() {
        throw new Error('parsed trailing cached tool');
      },
    });

    const store = normalizeRemoteMcpStore({
      servers: [{ ...savedServer, cachedTools: tools }],
    });

    expect(store.servers[0]?.cachedTools).toHaveLength(MAX_CACHED_TOOLS_PER_SERVER);
  });

  it('drops oversized cached tool schemas and truncates long descriptions', () => {
    const oversized = {
      description: 'tool',
      inputSchema: { pad: 'x'.repeat(MAX_CACHED_TOOL_SCHEMA_BYTES), type: 'object' },
      name: 'oversized',
    };
    const verbose = {
      description: 'd'.repeat(MAX_CACHED_TOOL_DESCRIPTION_CHARS + 50),
      inputSchema: { type: 'object' },
      name: 'verbose',
    };

    const store = normalizeRemoteMcpStore({
      servers: [{ ...savedServer, cachedTools: [oversized, verbose] }],
    });

    expect(store.servers[0]?.cachedTools.map(tool => tool.name)).toStrictEqual(['verbose']);
    expect(store.servers[0]?.cachedTools[0]?.description).toHaveLength(
      MAX_CACHED_TOOL_DESCRIPTION_CHARS
    );
  });

  it('caps cached tool bytes per server and across the store', () => {
    const makeTools = () =>
      Array.from({ length: 32 }, (_unused, index) => ({
        description: 'tool',
        inputSchema: { pad: 'x'.repeat(8 * 1024), type: 'object' },
        name: `tool-${index}`,
      }));
    const toolBytes = (tool: {
      readonly description?: string | undefined;
      readonly inputSchema: unknown;
      readonly name: string;
    }): number =>
      JSON.stringify(tool.inputSchema).length + (tool.description ?? '').length + tool.name.length;
    const store = normalizeRemoteMcpStore({
      servers: Array.from({ length: 6 }, (_unused, index) => ({
        ...savedServer,
        cachedTools: makeTools(),
        id: `server-${index}`,
        slug: `remote-${index}`,
        url: `https://remote${index}.example/mcp`,
      })),
    });

    let totalBytes = 0;
    for (const server of store.servers) {
      const bytes = server.cachedTools.reduce((sum, tool) => sum + toolBytes(tool), 0);
      expect(bytes).toBeLessThanOrEqual(MAX_CACHED_TOOLS_BYTES_PER_SERVER);
      totalBytes += bytes;
    }
    expect(store.servers[0]?.cachedTools.length).toBeLessThan(32);
    expect(totalBytes).toBeLessThanOrEqual(MAX_CACHED_TOOLS_TOTAL_BYTES);
  });

  it('filters legacy servers without parsing their inline cached tools', () => {
    const malformedInline = [{ inputSchema: 42, name: 7 }];
    const validInline = [{ inputSchema: { type: 'object' }, name: 'legacy-tool' }];
    const sibling = {
      ...savedServerRecord,
      cachedTools: validInline,
      id: 'server-2',
      slug: 'other',
      url: 'https://other.example/mcp',
    };
    const raw = {
      servers: [{ ...savedServerRecord, cachedTools: malformedInline }, sibling],
    };

    const removed = withoutRemoteMcpServerIf(raw, savedServer.id, () => true);

    expect(removed).toStrictEqual({ servers: [sibling] });
    expect((removed as { readonly servers: unknown[] }).servers[0]).toBe(sibling);
    expect(withoutRemoteMcpServerIf(raw, savedServer.id, () => false)).toBe(raw);
  });

  it('rejects duplicate normalized URLs', () => {
    const store = upsertRemoteMcpServer(
      { servers: [] },
      {
        allowInSafeMode: false,
        auth: { type: 'none' },
        displayName: 'First',
        enabled: true,
        url: 'https://remote.example/mcp/',
      }
    );

    expect(() =>
      upsertRemoteMcpServer(store, {
        allowInSafeMode: false,
        auth: { type: 'none' },
        displayName: 'Second',
        enabled: true,
        url: 'https://remote.example/mcp',
      })
    ).toThrow('Remote MCP URL is already saved.');

    expect(() =>
      upsertRemoteMcpServer(store, {
        allowInSafeMode: false,
        auth: { type: 'none' },
        displayName: 'Third',
        enabled: true,
        url: 'https://REMOTE.example:443/mcp',
      })
    ).toThrow('Remote MCP URL is already saved.');
  });

  it('deduplicates servers whose URLs differ by host casing and default port', () => {
    const first = { ...savedServer };
    const second = {
      ...savedServer,
      id: 'server-2',
      slug: 'server-two',
      url: 'https://REMOTE.example:443/mcp/',
    };

    const store = normalizeRemoteMcpStore({ servers: [first, second] });

    expect(store.servers.map(server => server.id)).toStrictEqual([first.id]);
    expect(store.servers[0]?.url).toBe('https://remote.example/mcp');
  });

  it('uniquifies slugs for same-named servers', () => {
    const store = upsertRemoteMcpServer(
      { servers: [] },
      {
        allowInSafeMode: false,
        auth: { type: 'none' },
        displayName: 'GitHub',
        enabled: true,
        url: 'https://a.example/mcp',
      }
    );
    const next = upsertRemoteMcpServer(store, {
      allowInSafeMode: false,
      auth: { type: 'none' },
      displayName: 'GitHub',
      enabled: true,
      url: 'https://b.example/mcp',
    });

    expect(next.servers.map(server => server.slug)).toStrictEqual(['github', 'github-2']);
  });

  it('clears connection state when URL changes', () => {
    expect(
      upsertRemoteMcpServer(
        { servers: [savedServer] },
        { ...savedServer, url: 'https://other.example/mcp' }
      )
    ).toStrictEqual({
      servers: [
        {
          ...savedServerMetadata,
          auth: { token: 'token-1', type: 'bearer' },
          cachedTools: [],
          status: 'untested',
          url: 'https://other.example/mcp',
        },
      ],
    });
  });

  it('clears connection state when auth type changes', () => {
    expect(
      upsertRemoteMcpServer(
        { servers: [savedServer] },
        { ...savedServer, auth: { headerName: 'X-Token', headerValue: 'secret', type: 'header' } }
      )
    ).toStrictEqual({
      servers: [
        {
          ...savedServerMetadata,
          auth: { headerName: 'X-Token', headerValue: 'secret', type: 'header' },
          cachedTools: [],
          status: 'untested',
        },
      ],
    });
  });

  it('clears connection state when same-type auth changes', () => {
    expect(
      upsertRemoteMcpServer(
        { servers: [savedServer] },
        { ...savedServer, auth: { token: 'token-2', type: 'bearer' } }
      )
    ).toStrictEqual({
      servers: [
        {
          ...savedServerMetadata,
          auth: { token: 'token-2', type: 'bearer' },
          cachedTools: [],
          status: 'untested',
        },
      ],
    });
  });

  it('keeps credentials and cached tools when disabling a server', () => {
    expect(
      upsertRemoteMcpServer({ servers: [savedServer] }, { ...savedServer, enabled: false })
    ).toStrictEqual({
      servers: [{ ...savedServer, enabled: false }],
    });
  });

  it('preserves cachedTools and status when only oauth tokens rotate', () => {
    const oauthServer = {
      ...savedServer,
      auth: {
        oauth: {
          clientInformation: { client_id: 'client-abc' },
          tokens: { access_token: 'old-token', token_type: 'Bearer' },
        },
        type: 'oauth',
      } as const,
    };

    const result = upsertRemoteMcpServer(
      { servers: [oauthServer] },
      {
        ...oauthServer,
        auth: {
          oauth: {
            clientInformation: { client_id: 'client-abc' },
            tokens: { access_token: 'new-token', token_type: 'Bearer' },
          },
          type: 'oauth',
        },
      }
    );

    expect(result.servers[0]?.status).toBe('connected');
    expect(result.servers[0]?.cachedTools).toStrictEqual(oauthServer.cachedTools);
  });

  it('clears connection state when oauth auth type changes to bearer', () => {
    const oauthServer = {
      ...savedServer,
      auth: { type: 'oauth' } as const,
    };

    const result = upsertRemoteMcpServer(
      { servers: [oauthServer] },
      { ...oauthServer, auth: { token: 'tok', type: 'bearer' } }
    );

    expect(result.servers[0]?.status).toBe('untested');
    expect(result.servers[0]?.cachedTools).toStrictEqual([]);
  });
});

describe('serialized store updates', () => {
  /* Resolving a controlled storage promise only queues continuations; run those
     microtasks until the observable state is reached. No wall-clock waiting. */
  const drainUntil = async (condition: () => boolean): Promise<void> => {
    for (let attempts = 0; attempts < 100; attempts += 1) {
      if (condition()) {
        return;
      }
      // eslint-disable-next-line no-await-in-loop -- one microtask hop per attempt
      await Promise.resolve();
    }
    throw new Error('storage continuations never reached the expected state');
  };

  it('keeps both overlapping updates when a second starts mid-flight', async () => {
    const loads: { readonly key: string; readonly load: PromiseWithResolvers<unknown> }[] = [];
    const saves: (PromiseWithResolvers<void> & {
      readonly key: string;
      readonly value: unknown;
    })[] = [];
    const storedValues = new Map<string, unknown>([[REMOTE_MCP_STORAGE_KEY, { servers: [] }]]);

    const storage: RemoteMcpStorageArea = {
      getItem: key => {
        if (key === REMOTE_MCP_REVISION_STORAGE_KEY) {
          return storedValues.get(key);
        }
        const load = Promise.withResolvers<unknown>();
        loads.push({ key, load });
        return load.promise;
      },
      setItem: async (key, value) => {
        const save = Promise.withResolvers<void>();
        saves.push({ ...save, key, value });
        await save.promise;
        storedValues.set(key, value);
      },
    };

    const first = updateRemoteMcpStore(storage, store => {
      const nextStore: RemoteMcpStore = {
        servers: [
          ...store.servers,
          { ...savedServer, id: 'server-a', slug: 'server-a', url: 'https://server-a.example/mcp' },
        ],
      };
      return { result: nextStore, store: nextStore };
    });
    /* The second call arrives while the first one is still loading. */
    const second = updateRemoteMcpStore(storage, store => {
      const nextStore: RemoteMcpStore = {
        servers: [
          ...store.servers,
          { ...savedServer, id: 'server-b', slug: 'server-b', url: 'https://server-b.example/mcp' },
        ],
      };
      return { result: nextStore, store: nextStore };
    });

    /* The previous test queued on the chain, so these updates start on the next microtask. */
    await drainUntil(() => loads.length === 2);
    expect(loads.map(entry => entry.key)).toStrictEqual([
      REMOTE_MCP_STORAGE_KEY,
      REMOTE_MCP_TOOLS_STORAGE_KEY,
    ]);

    loads[0]?.load.resolve({ servers: [] });
    loads[1]?.load.resolve(undefined);
    await drainUntil(() => saves.length === 1);
    expect(saves[0]?.key).toBe(REMOTE_MCP_REVISION_STORAGE_KEY);
    saves[0]?.resolve();
    await drainUntil(() => saves.length === 2);
    expect(saves[1]?.key).toBe(REMOTE_MCP_TOOLS_STORAGE_KEY);
    expect(
      (saves[1]!.value as { readonly tools: Record<string, unknown> }).tools['server-a']
    ).toStrictEqual(savedServer.cachedTools);

    saves[1]?.resolve();
    await drainUntil(() => saves.length === 3);
    expect(saves[2]?.key).toBe(REMOTE_MCP_STORAGE_KEY);
    expect((saves[2]!.value as RemoteMcpStore).servers.map(server => server.id)).toStrictEqual([
      'server-a',
    ]);

    saves[2]?.resolve();
    await drainUntil(() => saves.length === 4);
    expect(saves[3]?.key).toBe(REMOTE_MCP_REVISION_STORAGE_KEY);

    saves[3]?.resolve();
    await drainUntil(() => loads.length === 4);

    /* The second update loads the split store the first one just saved. */
    loads[2]?.load.resolve(storedValues.get(REMOTE_MCP_STORAGE_KEY));
    loads[3]?.load.resolve(storedValues.get(REMOTE_MCP_TOOLS_STORAGE_KEY));
    await drainUntil(() => saves.length === 5);
    expect(saves[4]?.key).toBe(REMOTE_MCP_REVISION_STORAGE_KEY);
    saves[4]?.resolve();
    await drainUntil(() => saves.length === 6);
    expect(saves[5]?.key).toBe(REMOTE_MCP_TOOLS_STORAGE_KEY);
    expect(
      Object.keys((saves[5]!.value as { readonly tools: Record<string, unknown> }).tools).toSorted()
    ).toStrictEqual(['server-a', 'server-b']);

    saves[5]?.resolve();
    await drainUntil(() => saves.length === 7);
    expect(saves[6]?.key).toBe(REMOTE_MCP_STORAGE_KEY);
    expect((saves[6]!.value as RemoteMcpStore).servers.map(server => server.id)).toStrictEqual([
      'server-a',
      'server-b',
    ]);

    saves[6]?.resolve();
    await drainUntil(() => saves.length === 8);
    expect(saves[7]?.key).toBe(REMOTE_MCP_REVISION_STORAGE_KEY);

    saves[7]?.resolve();
    const outcomes = await Promise.all([first, second]);
    expect(outcomes.map(outcome => outcome.status)).toStrictEqual(['applied', 'applied']);

    expect(
      normalizeRemoteMcpStore(storedValues.get(REMOTE_MCP_STORAGE_KEY)).servers.map(
        server => server.id
      )
    ).toStrictEqual(['server-a', 'server-b']);
  });

  it('restores cached tools when an account switch supersedes a tools write', async () => {
    const serverKey = `${REMOTE_MCP_STORAGE_KEY}:account-a`;
    const toolsKey = `${REMOTE_MCP_TOOLS_STORAGE_KEY}:account-a`;
    const values = new Map<string, unknown>([
      [serverKey, { servers: [savedServerRecord] }],
      [toolsKey, { tools: { [savedServer.id]: savedServer.cachedTools } }],
    ]);
    const toolsSave = Promise.withResolvers<void>();
    let toolsSaveStarted = false;
    const storage: RemoteMcpStorageArea = {
      getItem: key => values.get(key),
      setItem: async (key, value) => {
        values.set(key, value);
        if (key === toolsKey && !toolsSaveStarted) {
          toolsSaveStarted = true;
          await toolsSave.promise;
        }
      },
    };

    setAccountScope('account-a');
    try {
      const pending = updateRemoteMcpStore(storage, store => ({
        result: undefined,
        store: {
          servers: store.servers.map(server => ({ ...server, cachedTools: [] })),
        },
      }));
      await drainUntil(() => toolsSaveStarted);
      setAccountScope('account-b');
      toolsSave.resolve();
      await expect(pending).resolves.toStrictEqual({ status: 'superseded' });
      expect(values.get(toolsKey)).toStrictEqual({
        tools: { [savedServer.id]: savedServer.cachedTools },
      });
    } finally {
      setAccountScope(null);
    }
  });

  it('drops a pending update instead of persisting it under the next account', async () => {
    const writes = new Map<string, unknown>();
    const load = Promise.withResolvers<unknown>();
    const storage: RemoteMcpStorageArea = {
      getItem: () => load.promise,
      setItem: (key, value) => {
        writes.set(key, value);
      },
    };
    setAccountScope('account-a');
    try {
      const pending = updateRemoteMcpStore(storage, store => {
        const next: RemoteMcpStore = { servers: [...store.servers, savedServer] };
        return { result: next, store: next };
      });
      setAccountScope('account-b');
      load.resolve({ servers: [] });
      await expect(pending).resolves.toStrictEqual({ status: 'superseded' });
      expect([...writes.keys()]).toStrictEqual([]);
    } finally {
      setAccountScope(null);
    }
  });

  it('drops a pending OAuth update instead of persisting it under the next account', async () => {
    const writes = new Map<string, unknown>();
    const load = Promise.withResolvers<unknown>();
    const storage: RemoteMcpStorageArea = {
      getItem: () => load.promise,
      setItem: (key, value) => {
        writes.set(key, value);
      },
    };
    setAccountScope('account-a');
    try {
      const pending = updateRemoteMcpOAuthState(storage, savedServer.id, {
        tokens: { access_token: 'oauth-token', token_type: 'Bearer' },
      });
      setAccountScope('account-b');
      load.resolve({ servers: [{ ...savedServer, auth: { type: 'oauth' } }] });
      await expect(pending).resolves.toStrictEqual({ status: 'superseded' });
      expect([...writes.keys()]).toStrictEqual([]);
    } finally {
      setAccountScope(null);
    }
  });
});
