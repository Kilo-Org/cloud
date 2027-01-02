/* eslint-disable max-lines -- one account-boundary suite shares its in-test encrypted-kv and secure-store disks */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ModelRequest, type Tool, type ToolDefinition } from '@kilocode/harness-sdk';

import {
  CHAT_BACKENDS_KEY,
  REMOTE_MCP_OAUTH_KEY,
  REMOTE_MCP_SERVERS_KEY,
  SETTINGS_TOOLS_ENABLED_KEY,
} from '@/lib/storage-keys';

import {
  addChatBackend,
  clearChatBackends,
  listChatBackends,
  type StoredChatBackend,
  waitForChatBackends,
} from './backend-store';
import type * as NativeToolSchema from './native-tool-schema';
import type * as TitleModule from './title';

/**
 * What is dropped when the account goes.
 *
 * The places remembered for a chat scope are cached so the same account and
 * organization answer with the same object — a fresh one each render would
 * re-run the open effect. The remote MCP connection and the servers stored
 * behind it carry a secret, the settings-tools group switch is account-scoped,
 * and the per-chat web-search choice belongs to a chat that is going away. All
 * of them are dropped with the chats rather than kept for the next person to
 * sign in.
 *
 * The Kilo MCP connection is dropped here too, and so are the per-chat
 * settings of the chats being deleted. What this file proves about them is the
 * boundary, not the discovery: the connection is really opened, then really
 * read back gone (`kilo-mcp.test.ts` owns the discovery itself).
 */

vi.mock('./registry', () => ({
  releaseEveryChat: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./store', () => ({
  wipeChats: vi.fn(() => Promise.resolve(['gone'])),
}));

const derivedLabelCacheClear = vi.hoisted(() => vi.fn());
vi.mock('./title', async importOriginal => {
  const actual = await importOriginal<typeof TitleModule>();
  return {
    ...actual,
    clearDerivedChatTextCache: () => {
      derivedLabelCacheClear();
      actual.clearDerivedChatTextCache();
    },
  };
});

const omittedToolsSpy = vi.hoisted(() => vi.fn());
vi.mock('./native-tool-schema', async importOriginal => {
  const actual = await importOriginal<typeof NativeToolSchema>();
  return {
    ...actual,
    omittedTools: (...args: Parameters<typeof actual.omittedTools>) => {
      omittedToolsSpy(...args);
      return actual.omittedTools(...args);
    },
  };
});

// The Kilo MCP module runs for real. What a boundary has to drop is the cache
// and the stored setting themselves, so the fakes below are its dependencies,
// the way `kilo-mcp.test.ts` fakes them, and the encrypted-kv mock underneath
// is the store both modules write through.
const kiloMcpConfig = vi.hoisted(() => ({
  KILO_MCP_URL: 'https://mcp.example' as string | undefined,
}));
vi.mock('@/lib/config', () => kiloMcpConfig);
// One epoch for the whole file: nothing here bumps it, and the secure-store
// preference a boundary clears writes through `isCurrentAuthEpoch`.
vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => 0,
  isCurrentAuthEpoch: (epoch: number) => epoch === 0,
}));

/**
 * The plugin, answering with one tool so the connection has something to
 * cache. None of the transport is under test here; what the boundary drops is.
 */
vi.mock('@kilocode/harness-sdk/plugins/remote-mcp', () => ({
  RemoteMcpError: class FakeRemoteMcpError extends Error {
    readonly kind: string;
    constructor(fields: {
      readonly serverId: string;
      readonly kind: string;
      readonly cause: unknown;
    }) {
      super(`${fields.serverId}: ${fields.kind}`);
      this.name = 'RemoteMcpError';
      this.kind = fields.kind;
    }
  },
  clearRemoteMcpSessions: vi.fn(),
  invalidateRemoteMcpSessions: vi.fn(),
  remoteMcpTools: () => Effect.succeed([tool]),
}));

// One in-test disk behind the encrypted-kv boundary. The per-chat preferences
// a boundary module writes land here, so a test waits on the stored value
// instead of on a number of event-loop turns. Each mock returns a settled
// promise, because an `async` arrow with nothing to await fails the linter.
const encryptedKv = vi.hoisted(() => new Map<string, string>());
vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: () => Promise.resolve({}),
  getItem: (scope: string, key: string) =>
    Promise.resolve(encryptedKv.get(`${scope}:${key}`) ?? null),
  setItem: (scope: string, key: string, value: string) => {
    encryptedKv.set(`${scope}:${key}`, value);
    return Promise.resolve();
  },
  removeItem: (scope: string, key: string) => {
    encryptedKv.delete(`${scope}:${key}`);
    return Promise.resolve();
  },
  removeKeyPrefix: (scope: string, prefix: string) => {
    const fullPrefix = `${scope}:${prefix}`;
    for (const key of encryptedKv.keys()) {
      if (key.startsWith(fullPrefix)) {
        encryptedKv.delete(key);
      }
    }
    return Promise.resolve();
  },
}));

// The remote MCP store and the settings-tools switch ride on the shared
// SecureStore preference, which pulls sonner-native -> react-native (Flow
// `import typeof`) into the node test environment. Mock the native boundary
// with an in-test disk: the real stores under test can be seeded, read and
// cleared, and a test can wait until a write has landed.
const secureStore = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  deleteGates: new Map<string, Promise<undefined>>(),
  deleteFailures: new Set<string>(),
}));
vi.mock('expo-secure-store', () => ({
  getItemAsync: (key: string) => Promise.resolve(secureStore.disk.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    secureStore.disk.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: async (key: string) => {
    await secureStore.deleteGates.get(key);
    if (secureStore.deleteFailures.has(key)) {
      throw new Error('keychain refused');
    }
    secureStore.disk.delete(key);
  },
}));

vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));

vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: vi.fn() } }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'a0000000-0000-4000-8000-000000000001' }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  getCommittedConnectivityStatus: () => 'online',
}));

const { chatPlaceOf, forgetChatPlaces } = await import('./scope');
const { addRemoteMcpServer, clearRemoteMcpServers, listRemoteMcpServers, parseRemoteMcpServers } =
  await import('./remote-mcp-store');
const { remoteMcpState } = await import('./remote-mcp');
const { clearSettingsToolsEnabled, isSettingsToolsEnabled, setSettingsToolsEnabled } =
  await import('./settings-tools-switch');
const { ensureKiloMcp, forgetKiloMcp, kiloMcpState, kiloMcpTools, mcpEnabledFor, setMcpEnabled } =
  await import('./kilo-mcp');
const { forgetCallResults, mcpCallResultOf, rememberCallResult } =
  await import('./remote-mcp-call-results');
const { clearNativeToolSchemaCache, nativeRequest } = await import('./native-request');
const { clearNativeToolOmissionCache, omittedToolsCached } =
  await import('./native-tool-omission-cache');
const {
  clearChatsForSignOut,
  forgetMcpState,
  releaseChatsForAccountSwitch,
  waitForMcpStateClears,
} = await import('./sign-out');
const { wipeChats } = await import('./store');
const { askedIn, rememberAsked } = await import('./pending');
const { setWebSearchEnabled, webSearchEnabledFor } = await import('./web-search-setting');

/** The one tool the fake Kilo server offers, named the way the harness names it. */
const tool: Tool = {
  definition: {
    name: 'mcp_kilo_read-file',
    description: 'Reads one file.',
    parameters: { type: 'object', properties: {} },
  },
  run: () => Effect.succeed(''),
};

/** The place the Kilo connection is discovered for. */
const place = { chatScope: 'user-1:personal', org: { kind: 'personal' } } as const;

/** A remote server the account added, so the clears have something to drop. */
function addServer(): void {
  addRemoteMcpServer({
    name: 'Alpha',
    url: 'https://alpha.example/mcp',
    auth: { type: 'none' },
    enabled: true,
  });
}

/** A custom backend the account added, so the clear has a credential to erase. */
function addTestChatBackend(): StoredChatBackend {
  return addChatBackend({
    name: 'Private',
    baseUrl: 'https://private.example/v1',
    apiKind: 'chat_completions',
    apiKey: 'test-account-key',
    headers: { 'x-private-header': 'test-account-header' },
    models: [{ id: 'model', name: 'Model', tools: false, images: false, reasoning: false }],
    allowLocalHttp: false,
  });
}

/** Its converted identity shows a schema-cache hit or miss across a clear. */
const schemaTool: ToolDefinition = {
  name: 'lookup',
  description: 'Looks something up',
  parameters: {
    type: 'object',
    properties: { query: { type: 'string', description: 'What to find' } },
    required: ['query'],
  },
};

const schemaRequest: ModelRequest = {
  model: 'system',
  maxTokens: 1024,
  cacheKey: 'chat',
  tools: [schemaTool],
  prompt: {
    system: [{ text: 'Be brief.', cache: false }],
    messages: [{ role: 'user', cache: false, parts: [{ kind: 'text', text: 'Hi' }] }],
  },
};

const nativeOptions = { id: 'request-1', ceiling: 0, tools: true, images: false };

/** Converts the schema tool through the real cache, so its identity shows a hit or miss. */
function nativeRequestWithSchemaTool(): ReturnType<typeof nativeRequest> {
  return nativeRequest(schemaRequest, nativeOptions);
}

/**
 * Seeds the two secured preferences the boundary drops, and waits until both
 * writes are on the fake disk and both stores have published them: a clear can
 * only be shown to erase a value that landed first.
 */
async function seedSecuredPreferences(): Promise<void> {
  addServer();
  setSettingsToolsEnabled(true);
  await vi.waitFor(() => {
    expect(
      parseRemoteMcpServers(secureStore.disk.get(REMOTE_MCP_SERVERS_KEY) ?? null)
    ).toHaveLength(1);
    expect(secureStore.disk.get(SETTINGS_TOOLS_ENABLED_KEY)).toBe('true');
    // A store publishes one microtask after its write lands.
    expect(listRemoteMcpServers()).toHaveLength(1);
    expect(remoteMcpState()).toHaveLength(1);
  });
}

/** Seeds a custom backend and waits until its credential is on the fake disk. */
async function seedChatBackend(): Promise<void> {
  await waitForChatBackends();
  const backend = addTestChatBackend();
  await vi.waitFor(() => {
    expect(secureStore.disk.get(CHAT_BACKENDS_KEY) ?? '').toContain(backend.id);
    expect(listChatBackends()).toEqual([backend]);
  });
}

/** Defers the next durable delete of one key until the returned release runs. */
function holdSecureStoreDelete(key: string): () => void {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  secureStore.deleteGates.set(key, promise);
  return () => {
    secureStore.deleteGates.delete(key);
    resolve(undefined);
  };
}

/** Seeds a stored OAuth state so the durable delete has something to remove. */
function seedRemoteMcpOAuth(): Promise<void> {
  secureStore.disk.set(
    REMOTE_MCP_OAUTH_KEY,
    JSON.stringify({ demo: { url: 'https://alpha.example/mcp' } })
  );
  return Promise.resolve();
}

beforeEach(() => {
  // A cache and a snapshot outlive a test file otherwise: the connection is a
  // module-level singleton, the way the app holds it.
  forgetKiloMcp();
  forgetChatPlaces();
  forgetCallResults();
  clearNativeToolSchemaCache();
  clearNativeToolOmissionCache();
  omittedToolsSpy.mockClear();
  encryptedKv.clear();
  secureStore.disk.clear();
  secureStore.deleteGates.clear();
  secureStore.deleteFailures.clear();
  clearRemoteMcpServers();
  clearSettingsToolsEnabled();
  clearChatBackends();
  derivedLabelCacheClear.mockClear();
});

describe('the places remembered for a chat scope', () => {
  it('clears retained derived labels on sign-out and account switch', async () => {
    await clearChatsForSignOut('user-1');
    expect(derivedLabelCacheClear).toHaveBeenCalled();

    derivedLabelCacheClear.mockClear();
    await releaseChatsForAccountSwitch();
    expect(derivedLabelCacheClear).toHaveBeenCalled();
  });

  it('is dropped when the account signs out', async () => {
    const before = chatPlaceOf('user-1', null);
    expect(chatPlaceOf('user-1', null)).toBe(before);

    await clearChatsForSignOut('user-1');

    expect(chatPlaceOf('user-1', null)).not.toBe(before);
  });

  it('is dropped when another account signs in', async () => {
    const before = chatPlaceOf('user-1', 'org-1');

    await releaseChatsForAccountSwitch();

    expect(chatPlaceOf('user-1', 'org-1')).not.toBe(before);
  });
});

describe('remembered question targets', () => {
  it('discards the questions and targets of wiped chats without touching another account', async () => {
    await rememberAsked('gone', {
      text: 'unsent custom question',
      model: 'backend:private:1:model',
      effort: null,
      images: [],
    });
    await rememberAsked('kept', {
      text: 'another account question',
      model: 'kilo/one',
      effort: null,
      images: [],
    });

    await clearChatsForSignOut('user-1');

    expect(await askedIn('gone')).toBeNull();
    expect(await askedIn('kept')).toEqual({
      text: 'another account question',
      model: 'kilo/one',
      effort: null,
      images: [],
      failureKey: null,
    });
  });

  it('drops orphaned image rows left by a wiped chat', async () => {
    encryptedKv.set(
      'chat-kept-question-images:gone:orphan-ref',
      JSON.stringify({ media: 'image/png', data: 'eA==' })
    );

    await clearChatsForSignOut('user-1');

    expect(
      [...encryptedKv.keys()].filter(key => key.startsWith('chat-kept-question-images:'))
    ).toEqual([]);
  });

  it('keeps the questions and targets when an account switch retains its stored chats', async () => {
    await rememberAsked('gone', {
      text: 'unsent custom question',
      model: 'backend:private:1:model',
      effort: null,
      images: [],
    });

    await releaseChatsForAccountSwitch();

    expect(await askedIn('gone')).toEqual({
      text: 'unsent custom question',
      model: 'backend:private:1:model',
      effort: null,
      images: [],
      failureKey: null,
    });
  });

  it('reports a refused wipe and still fails the boundary', async () => {
    const question = {
      text: 'unsent custom question',
      model: 'backend:private:1:model',
      effort: null,
      images: [],
    };
    await rememberAsked('gone', question);
    /* The store refuses when its own write never closes, and the wipe is one
       transaction: nothing was deleted, so the boundary has to fail rather than
       report a sign-out that left the account's chat rows on the device. */
    const refusal = new Error('the store did not finish its write, so the chats were not wiped');
    vi.mocked(wipeChats).mockRejectedValueOnce(refusal);
    const warnings: string[] = [];
    const warned = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });

    try {
      await expect(clearChatsForSignOut('user-1')).rejects.toBe(refusal);
    } finally {
      warned.mockRestore();
    }

    // The only record that the departing account's rows are still there.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('could not be wiped');
    expect(warnings[0]).toContain(refusal.message);
    // Neither the account nor a chat: the line is a log, not an identifier dump.
    expect(warnings[0]).not.toContain('user-1');
    expect(warnings[0]).not.toContain('gone');
    // The questions go with the rows, so a refusal leaves both in place.
    expect(await askedIn('gone')).toEqual({ ...question, failureKey: null });
  });
});

describe('the centralized MCP teardown', () => {
  it('clears every MCP cache and store idempotently', async () => {
    await ensureKiloMcp(place);
    await seedSecuredPreferences();
    await seedChatBackend();
    rememberCallResult({
      tool: 'lookup',
      callId: 'call_kept',
      content: [{ type: 'text', text: 'kept' }],
      structuredContent: undefined,
    });
    const cachedSchema = nativeRequestWithSchemaTool();
    expect(cachedSchema.tools).toHaveLength(1);
    expect(nativeRequestWithSchemaTool().tools?.[0]).toBe(cachedSchema.tools?.[0]);
    expect(kiloMcpState()).toEqual({ status: 'ready', tools: [tool] });
    expect(listRemoteMcpServers()).toHaveLength(1);
    expect(isSettingsToolsEnabled()).toBe(true);
    expect(listChatBackends()).toHaveLength(1);
    expect(mcpCallResultOf('call_kept')).toBeDefined();

    forgetMcpState();
    forgetMcpState();
    await waitForMcpStateClears();

    expect(kiloMcpState()).toEqual({ status: 'idle' });
    expect(kiloMcpTools()).toEqual([]);
    expect(listRemoteMcpServers()).toEqual([]);
    expect(remoteMcpState()).toEqual([]);
    expect(isSettingsToolsEnabled()).toBe(false);
    expect(listChatBackends()).toEqual([]);
    expect(mcpCallResultOf('call_kept')).toBeUndefined();
    expect(nativeRequestWithSchemaTool().tools?.[0]).not.toBe(cachedSchema.tools?.[0]);
    expect(secureStore.disk.has(REMOTE_MCP_SERVERS_KEY)).toBe(false);
    expect(secureStore.disk.has(SETTINGS_TOOLS_ENABLED_KEY)).toBe(false);
    expect(secureStore.disk.has(CHAT_BACKENDS_KEY)).toBe(false);
  });

  it.each([
    ['sign-out', () => clearChatsForSignOut('user-1')],
    ['account switch', releaseChatsForAccountSwitch],
  ] as const)('clears the tool omission cache on %s', async (_boundary, clear) => {
    omittedToolsCached([schemaTool]);
    omittedToolsCached([schemaTool]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(1);

    await clear();

    omittedToolsCached([schemaTool]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['remote MCP servers', REMOTE_MCP_SERVERS_KEY, seedSecuredPreferences],
    ['remote MCP OAuth', REMOTE_MCP_OAUTH_KEY, seedRemoteMcpOAuth],
    ['settings tools switch', SETTINGS_TOOLS_ENABLED_KEY, seedSecuredPreferences],
    ['custom chat backends', CHAT_BACKENDS_KEY, seedChatBackend],
  ] as const)('waits for the durable %s delete before settling', async (_name, key, seed) => {
    await seed();
    const release = holdSecureStoreDelete(key);
    try {
      forgetMcpState();
      let settled = false;
      const observing = (async () => {
        await waitForMcpStateClears();
        settled = true;
      })();
      const { promise: tick, resolve: endTick } = Promise.withResolvers<undefined>();
      setTimeout(endTick, 0);
      await tick;
      expect(settled).toBe(false);
      expect(secureStore.disk.has(key)).toBe(true);

      release();
      await observing;
      expect(settled).toBe(true);
      expect(secureStore.disk.has(key)).toBe(false);
    } finally {
      release();
    }
  });

  it.each([
    ['remote MCP servers', REMOTE_MCP_SERVERS_KEY, seedSecuredPreferences],
    ['remote MCP OAuth', REMOTE_MCP_OAUTH_KEY, seedRemoteMcpOAuth],
    ['settings tools switch', SETTINGS_TOOLS_ENABLED_KEY, seedSecuredPreferences],
    ['custom chat backends', CHAT_BACKENDS_KEY, seedChatBackend],
  ] as const)('rejects when the durable %s delete fails', async (_name, key, seed) => {
    await seed();
    secureStore.deleteFailures.add(key);
    vi.useFakeTimers();
    try {
      forgetMcpState();
      const rejected = expect(waitForMcpStateClears()).rejects.toThrow(
        'The stored value could not be cleared'
      );
      await vi.runAllTimersAsync();
      await rejected;
      expect(secureStore.disk.has(key)).toBe(true);
    } finally {
      vi.useRealTimers();
      secureStore.deleteFailures.delete(key);
    }
  });

  it('waits for sibling durable deletes before rejecting a failed clear', async () => {
    await seedSecuredPreferences();
    await seedChatBackend();
    secureStore.deleteFailures.add(SETTINGS_TOOLS_ENABLED_KEY);
    const releaseBackends = holdSecureStoreDelete(CHAT_BACKENDS_KEY);
    vi.useFakeTimers();
    try {
      forgetMcpState();
      let outcome: unknown = null;
      let settled = false;
      const observed = (async () => {
        try {
          await waitForMcpStateClears();
        } catch (error) {
          outcome = error;
        } finally {
          settled = true;
        }
      })();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(settled).toBe(false);

      releaseBackends();
      await observed;
      expect(settled).toBe(true);
      expect(outcome).toBeInstanceOf(Error);
    } finally {
      releaseBackends();
      vi.useRealTimers();
      secureStore.deleteFailures.delete(SETTINGS_TOOLS_ENABLED_KEY);
    }
  });
});

describe('the per-chat web-search choice', () => {
  it('is dropped with the wiped chats and left on the chats that stay', async () => {
    await setWebSearchEnabled('gone', false);
    await setWebSearchEnabled('kept', false);
    // Off differs from the default of a Kilo model, so a setting that did not
    // land cannot read as off here.
    expect(await webSearchEnabledFor('gone', 'kilo/one')).toBe(false);
    expect(await webSearchEnabledFor('kept', 'kilo/one')).toBe(false);

    await clearChatsForSignOut('user-1');

    // The wiped chat reads the default of the model its next question goes to,
    // which a stored choice of off cannot produce. The chat of another account
    // keeps the choice it made.
    expect(await webSearchEnabledFor('gone', 'kilo/one')).toBe(true);
    expect(await webSearchEnabledFor('kept', 'kilo/one')).toBe(false);
  });
});

describe('the Kilo MCP connection', () => {
  it('is dropped when the account signs out', async () => {
    await ensureKiloMcp(place);
    // The tools are cached against the token they were discovered with, so a
    // connection that landed is what a clear has to take away.
    expect(kiloMcpTools()).toEqual([tool]);
    expect(kiloMcpState()).toEqual({ status: 'ready', tools: [tool] });

    await clearChatsForSignOut('user-1');

    expect(kiloMcpState()).toEqual({ status: 'idle' });
    expect(kiloMcpTools()).toEqual([]);
  });

  it('is dropped when another account signs in', async () => {
    await ensureKiloMcp(place);
    expect(kiloMcpState()).toEqual({ status: 'ready', tools: [tool] });

    await releaseChatsForAccountSwitch();

    expect(kiloMcpState()).toEqual({ status: 'idle' });
    expect(kiloMcpTools()).toEqual([]);
  });
});

describe('the per-chat Kilo MCP setting', () => {
  it('is dropped with the wiped chats and left on the chats that stay', async () => {
    await setMcpEnabled('gone', false);
    await setMcpEnabled('kept', false);
    // Off differs from the default, so a setting that did not land cannot read
    // as off here.
    expect(await mcpEnabledFor('gone')).toBe(false);

    await clearChatsForSignOut('user-1');

    // Absent reads as on, which a stored choice of off cannot produce. The
    // chat of another account keeps the choice it made.
    expect(await mcpEnabledFor('gone')).toBe(true);
    expect(await mcpEnabledFor('kept')).toBe(false);
  });
});

describe('the remote MCP connection and its stored servers', () => {
  it('are dropped when the account signs out', async () => {
    await seedSecuredPreferences();
    expect(listRemoteMcpServers()).toHaveLength(1);
    expect(remoteMcpState()).toHaveLength(1);
    expect(isSettingsToolsEnabled()).toBe(true);

    await clearChatsForSignOut('user-1');

    expect(listRemoteMcpServers()).toEqual([]);
    expect(remoteMcpState()).toEqual([]);
    // The group switch is account-scoped: the next account starts from its
    // default rather than inheriting the previous account's choice.
    expect(isSettingsToolsEnabled()).toBe(false);
    // The erase reaches the disk, not only the snapshots the screens read.
    await vi.waitFor(() => {
      expect(secureStore.disk.has(REMOTE_MCP_SERVERS_KEY)).toBe(false);
      expect(secureStore.disk.has(SETTINGS_TOOLS_ENABLED_KEY)).toBe(false);
    });
  });

  it('are dropped when another account signs in', async () => {
    await seedSecuredPreferences();
    expect(listRemoteMcpServers()).toHaveLength(1);
    expect(remoteMcpState()).toHaveLength(1);
    expect(isSettingsToolsEnabled()).toBe(true);

    await releaseChatsForAccountSwitch();

    expect(listRemoteMcpServers()).toEqual([]);
    expect(remoteMcpState()).toEqual([]);
    expect(isSettingsToolsEnabled()).toBe(false);
    await vi.waitFor(() => {
      expect(secureStore.disk.has(REMOTE_MCP_SERVERS_KEY)).toBe(false);
      expect(secureStore.disk.has(SETTINGS_TOOLS_ENABLED_KEY)).toBe(false);
    });
  });
});

describe('custom backend credentials at account boundaries', () => {
  it.each([
    [
      'sign-out',
      async () => {
        await clearChatsForSignOut('user-1');
      },
    ],
    ['account switch', releaseChatsForAccountSwitch],
  ])('removes the departing account profile on %s', async (_boundary, clear) => {
    await waitForChatBackends();
    const backend = addTestChatBackend();
    expect(listChatBackends()).toEqual([backend]);
    await clear();
    expect(listChatBackends()).toEqual([]);
  });
});
