import { beforeEach, describe, expect, it, vi } from 'vitest';

import { isPendingClearStorageKey, pendingClearStorageValue } from '@/test/pending-clear-storage';

import type * as RemoteMcpStoreModule from './remote-mcp-store';
import {
  addRemoteMcpServer,
  clearRemoteMcpServers,
  deleteRemoteMcpServer,
  listRemoteMcpServers,
  parseRemoteMcpServers,
  setRemoteMcpServerEnabled,
  type StoredRemoteMcpServer,
  updateRemoteMcpServer,
} from './remote-mcp-store';

const { getItemAsync, setItemAsync, deleteItemAsync } = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('expo-secure-store', () => ({ getItemAsync, setItemAsync, deleteItemAsync }));

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock('@sentry/react-native', () => ({ captureException }));

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: toastError } }));

// The store is a module-level singleton that starts one disk read when it is
// constructed, so a fresh module graph gives a truly cold store whose read can
// be exercised end to end. Awaiting the import settles module evaluation, which
// starts the read but does not wait for it.
function freshStore(): Promise<typeof RemoteMcpStoreModule> {
  vi.resetModules();
  return import('./remote-mcp-store');
}

/** A complete draft, so each test names only the field it is about. */
function draft(
  fields: Pick<Parameters<typeof addRemoteMcpServer>[0], 'name' | 'url'> &
    Partial<Parameters<typeof addRemoteMcpServer>[0]>
): Parameters<typeof addRemoteMcpServer>[0] {
  return { auth: { type: 'none' }, enabled: true, ...fields };
}

/** A persisted row, so a test writes only the fields it is about. */
function row(id: string, fields: Partial<StoredRemoteMcpServer> = {}): StoredRemoteMcpServer {
  return {
    id,
    name: id,
    url: `https://${id}.example/mcp`,
    auth: { type: 'none' },
    enabled: true,
    ...fields,
  };
}

/**
 * The invariant every stored id holds, whichever path wrote it: it is neither
 * the built-in server's own id nor an id that carries on from it, because the
 * tool names of such an id are names the built-in server may offer itself, it
 * stays callable-name safe, and no two of them are the same. Which free id is
 * chosen is incidental and is not pinned.
 */
function expectFreeIds(ids: readonly string[]): void {
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) {
    expect(id).not.toMatch(/^kilo(_|$)/u);
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/u);
  }
}

beforeEach(() => {
  getItemAsync.mockReset();
  setItemAsync.mockReset();
  deleteItemAsync.mockReset();
  captureException.mockReset();
  toastError.mockReset();
  clearRemoteMcpServers();
});

describe('parseRemoteMcpServers', () => {
  it('returns an empty list for null and malformed JSON', () => {
    expect(parseRemoteMcpServers(null)).toEqual([]);
    expect(parseRemoteMcpServers('not json')).toEqual([]);
    expect(parseRemoteMcpServers('{"not":"an array"}')).toEqual([]);
  });

  it('drops an entry whose id is not callable-name safe', () => {
    const unsafe = row('has space', { name: 'Bad', url: 'https://bad.example/mcp' });

    expect(parseRemoteMcpServers(JSON.stringify([unsafe]))).toEqual([]);
  });

  it('loads a reserved entry beside a free one, each under its own id', () => {
    const reserved = row('kilo', {
      name: 'Kilo',
      url: 'https://kilo.example/mcp/',
      auth: { type: 'bearer', token: 'secret' },
      enabled: false,
    });
    const kept = row('kilo-2', { name: 'Kilo Two' });
    const servers = parseRemoteMcpServers(JSON.stringify([reserved, kept]));

    expect(servers).toEqual([
      { ...reserved, id: expect.any(String), url: 'https://kilo.example/mcp' },
      kept,
    ]);
    expect(servers[0]?.id).not.toBe(kept.id);
    expectFreeIds(servers.map(server => server.id));
  });

  it('loads two entries whose ids extend the built-in one under distinct free ids', () => {
    const first = row('kilo_notes', { name: 'Notes' });
    const second = row('kilo_notes', { name: 'More Notes', url: 'https://more.example/mcp' });
    const servers = parseRemoteMcpServers(JSON.stringify([first, second]));

    expect(servers).toEqual([
      { ...first, id: expect.any(String) },
      { ...second, id: expect.any(String) },
    ]);
    expectFreeIds(servers.map(server => server.id));
  });

  it('keeps an endpoint for the row written first, whichever id it carries', () => {
    const first = row('kilo', { name: 'Kilo', url: 'https://one.example/mcp' });
    const servers = parseRemoteMcpServers(
      JSON.stringify([first, row('notes', { name: 'Notes', url: 'https://one.example/mcp' })])
    );

    expect(servers).toEqual([{ ...first, id: expect.any(String) }]);
    expectFreeIds(servers.map(server => server.id));
  });

  it('normalizes a stored URL and keeps a valid server', () => {
    const stored = row('alpha', {
      name: 'Alpha',
      url: 'https://alpha.example/mcp/',
      auth: { type: 'bearer', token: 'secret' },
      enabled: false,
    });

    expect(parseRemoteMcpServers(JSON.stringify([stored]))).toEqual([
      { ...stored, url: 'https://alpha.example/mcp' },
    ]);
  });

  it('keeps one server when two persisted rows name one root endpoint', () => {
    const first = row('alpha', {
      name: 'Alpha',
      url: 'https://alpha.example/',
      auth: { type: 'bearer', token: 'secret' },
    });
    const second = row('beta', { name: 'Beta', url: 'https://alpha.example' });

    expect(parseRemoteMcpServers(JSON.stringify([first, second]))).toEqual([
      { ...first, url: 'https://alpha.example' },
    ]);
  });

  it('keeps valid servers and credentials when another persisted entry is malformed', () => {
    const valid = {
      id: 'alpha',
      name: 'Alpha',
      url: 'https://alpha.example/mcp',
      auth: { type: 'bearer', token: 'secret' },
      enabled: true,
    };
    expect(
      parseRemoteMcpServers(
        JSON.stringify([
          { ...valid, id: 'has space' },
          valid,
          { ...valid, id: 'bad-auth', auth: { type: 'bearer', token: 42 } },
        ])
      )
    ).toEqual([valid]);
  });
});

describe('remote MCP server store', () => {
  it('adds a server and lists it', () => {
    const server = addRemoteMcpServer(draft({ name: 'GitHub', url: 'https://github.example/mcp' }));

    expect(server.id).toBe('github');
    expect(listRemoteMcpServers()).toEqual([server]);
  });

  it('refuses a duplicate URL after normalization', () => {
    addRemoteMcpServer(draft({ name: 'First', url: 'https://remote.example/mcp/' }));

    expect(() =>
      addRemoteMcpServer(draft({ name: 'Second', url: 'https://remote.example/mcp' }))
    ).toThrow(expect.objectContaining({ problem: 'duplicateUrl' }));
    expect(listRemoteMcpServers()).toHaveLength(1);
  });

  it('refuses an edit that names a missing server', () => {
    expect(() => updateRemoteMcpServer('missing', { name: 'Ghost' })).toThrow(
      expect.objectContaining({ problem: 'notFound' })
    );
    expect(() => deleteRemoteMcpServer('missing')).toThrow(
      expect.objectContaining({ problem: 'notFound' })
    );
    expect(() => setRemoteMcpServerEnabled('missing', false)).toThrow(
      expect.objectContaining({ problem: 'notFound' })
    );
  });

  it('refuses an edit that reuses another server URL', () => {
    addRemoteMcpServer(draft({ name: 'Alpha', url: 'https://a.example/mcp' }));
    const second = addRemoteMcpServer(draft({ name: 'Beta', url: 'https://b.example/mcp' }));

    expect(() => updateRemoteMcpServer(second.id, { url: 'https://a.example/mcp' })).toThrow(
      expect.objectContaining({ problem: 'duplicateUrl' })
    );
    expect(listRemoteMcpServers().map(server => server.url)).toEqual([
      'https://a.example/mcp',
      'https://b.example/mcp',
    ]);
  });

  it('uniquifies ids for two servers with the same name', () => {
    const first = addRemoteMcpServer(draft({ name: 'GitHub', url: 'https://a.example/mcp' }));
    const second = addRemoteMcpServer(draft({ name: 'GitHub', url: 'https://b.example/mcp' }));

    expect(first.id).toBe('github');
    expect(second.id).toBe('github-2');
    expect(listRemoteMcpServers().map(server => server.id)).toEqual(['github', 'github-2']);
  });

  it('stores a server named Kilo outside the built-in namespace', () => {
    const first = addRemoteMcpServer(draft({ name: 'Kilo', url: 'https://one.example/mcp' }));
    const second = addRemoteMcpServer(draft({ name: 'Kilo', url: 'https://two.example/mcp' }));

    expectFreeIds([first.id, second.id]);
    expect(listRemoteMcpServers()).toEqual([first, second]);
  });

  it('stores a draft that requests an id inside the built-in namespace under a free one', () => {
    const plain = addRemoteMcpServer(
      draft({ name: 'Notes', url: 'https://a.example/mcp', id: 'kilo' })
    );
    const extended = addRemoteMcpServer(
      draft({ name: 'More', url: 'https://b.example/mcp', id: 'kilo_notes' })
    );

    expectFreeIds([plain.id, extended.id]);
    expect(listRemoteMcpServers()).toEqual([plain, extended]);
  });

  it('edits a server in place and keeps its id and position', () => {
    const first = addRemoteMcpServer(draft({ name: 'Alpha', url: 'https://a.example/mcp' }));
    const second = addRemoteMcpServer(draft({ name: 'Beta', url: 'https://b.example/mcp' }));

    const updated = updateRemoteMcpServer(first.id, { name: 'Alpha Two', enabled: false });

    const servers = listRemoteMcpServers();
    expect(servers.map(server => server.id)).toEqual([first.id, second.id]);
    expect(servers[0]).toEqual(updated);
    expect(servers[0]?.name).toBe('Alpha Two');
    expect(servers[0]?.url).toBe('https://a.example/mcp');
    expect(servers[1]).toEqual(second);
  });

  it('deletes one server and keeps the rest', () => {
    const first = addRemoteMcpServer(draft({ name: 'Alpha', url: 'https://a.example/mcp' }));
    const second = addRemoteMcpServer(draft({ name: 'Beta', url: 'https://b.example/mcp' }));

    const removed = deleteRemoteMcpServer(first.id);

    expect(removed).toEqual(first);
    expect(listRemoteMcpServers()).toEqual([second]);
  });

  it('flips only the named server when enabling or disabling', () => {
    const first = addRemoteMcpServer(draft({ name: 'Alpha', url: 'https://a.example/mcp' }));
    const second = addRemoteMcpServer(draft({ name: 'Beta', url: 'https://b.example/mcp' }));

    setRemoteMcpServerEnabled(second.id, false);

    const servers = listRemoteMcpServers();
    expect(servers[0]?.enabled).toBe(true);
    expect(servers[0]?.id).toBe(first.id);
    expect(servers[1]?.enabled).toBe(false);
    expect(servers[1]).toEqual({ ...second, enabled: false });
  });

  it('starts empty when the persisted value is malformed', async () => {
    getItemAsync.mockImplementation(
      // eslint-disable-next-line typescript-eslint/promise-function-async -- the test double resolves immediately
      (key: string) =>
        Promise.resolve(
          isPendingClearStorageKey(key)
            ? pendingClearStorageValue(key, ['remote-mcp-servers'])
            : '{not json'
        )
    );
    const mod = await freshStore();

    await mod.whenRemoteMcpServersLoaded();

    expect(mod.getRemoteMcpServersHasLoaded()).toBe(true);
    expect(mod.listRemoteMcpServers()).toEqual([]);
  });

  it('loads a persisted list', async () => {
    const stored = {
      id: 'alpha',
      name: 'Alpha',
      url: 'https://alpha.example/mcp',
      auth: { type: 'none' },
      enabled: true,
    };
    getItemAsync.mockImplementation(
      // eslint-disable-next-line typescript-eslint/promise-function-async -- the test double resolves immediately
      (key: string) =>
        Promise.resolve(
          isPendingClearStorageKey(key)
            ? pendingClearStorageValue(key, ['remote-mcp-servers'])
            : JSON.stringify([stored])
        )
    );
    const mod = await freshStore();

    await mod.whenRemoteMcpServersLoaded();

    expect(mod.listRemoteMcpServers()).toEqual([stored]);
  });

  it('reports the list unread until the disk read settles', async () => {
    const read = Promise.withResolvers<string | null>();
    getItemAsync.mockImplementation(
      // eslint-disable-next-line typescript-eslint/promise-function-async -- the held read is released by the test
      (key: string) =>
        isPendingClearStorageKey(key)
          ? Promise.resolve(pendingClearStorageValue(key, ['remote-mcp-servers']))
          : read.promise
    );
    const mod = await freshStore();

    expect(mod.getRemoteMcpServersHasLoaded()).toBe(false);

    read.resolve(null);
    await mod.whenRemoteMcpServersLoaded();

    expect(mod.getRemoteMcpServersHasLoaded()).toBe(true);
  });

  it('unions a write with the persisted list when it races the cold read', async () => {
    const read = Promise.withResolvers<string | null>();
    getItemAsync.mockImplementation(
      // eslint-disable-next-line typescript-eslint/promise-function-async -- the held read is released by the test
      (key: string) =>
        isPendingClearStorageKey(key)
          ? Promise.resolve(pendingClearStorageValue(key, ['remote-mcp-servers']))
          : read.promise
    );
    const mod = await freshStore();

    mod.addRemoteMcpServer(draft({ name: 'New', url: 'https://new.example/mcp' }));

    read.resolve(
      JSON.stringify([
        {
          id: 'existing',
          name: 'Existing',
          url: 'https://existing.example/mcp',
          auth: { type: 'none' },
          enabled: true,
        },
      ])
    );
    // The merge lands in the store's value before the load promise resolves
    // (secure-store-preference sets the merge, then marks the load settled), so
    // the list is final here without polling.
    await mod.whenRemoteMcpServersLoaded();

    expect(mod.listRemoteMcpServers().map(server => server.id)).toEqual(['existing', 'new']);
  });
});
