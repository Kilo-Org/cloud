import { Effect, Result } from 'effect';
import { type Tool, ToolFailure } from '@kilocode/harness-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ChatToolGate, chatToolGate } from './chat-tool-gate';
import { type StoredRemoteMcpServer } from './remote-mcp-store';
import { discoveryOf, type RemoteMcpDiscovery } from './remote-mcp-state';
import { server, tool } from './remote-mcp.test-helpers';
import { chatToolNames, chatToolNamesStarting, chatTools, chatToolsWithMcp } from './tools';

// The base tool formats through the app's own `Intl` cache and the settings
// tools are wired to the device stores; what is under test is the gate over
// them, so the device-only parts are stubbed.
vi.mock('@/lib/intl-cache', () => ({
  dateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: 'Europe/Amsterdam' }) }),
}));
vi.mock('@/lib/settings/registry', () => ({
  settingsService: () => ({ settings: [], read: () => undefined, write: () => undefined }),
}));
vi.mock('@/lib/settings/confirm', () => ({ confirmSettingChange: () => undefined }));

// The one group switch, so the suite can move it.
const settings = vi.hoisted(() => ({ enabled: true }));
vi.mock('./settings-tools-switch', () => ({ isSettingsToolsEnabled: () => settings.enabled }));

// The servers' tools are discovered while the app runs and read through these;
// what is under test is what the gates do with them.
const mcp = vi.hoisted(() => ({
  tools: [] as { readonly definition: { readonly name: string } }[],
  enabled: new Map<string, boolean>(),
}));
vi.mock('./kilo-mcp', () => ({
  kiloMcpTools: () => mcp.tools,
  kiloMcpToolNames: () => mcp.tools.map(entry => entry.definition.name),
  mcpEnabledFor: async (sessionId: string) => {
    await Promise.resolve();
    return mcp.enabled.get(sessionId) ?? true;
  },
}));

const remote = vi.hoisted(() => ({
  servers: [] as StoredRemoteMcpServer[],
  discovered: new Map<string, RemoteMcpDiscovery>(),
}));
// What is faked here is the discovery; the join between a stored server and
// what it answered is the real one, so the names a chat is opened with are
// built the way they are on a device. The import is dynamic because a mock
// factory is hoisted above this file's imports and cannot read them.
vi.mock('./remote-mcp', async () => {
  const { remoteServerToolsFor } = await import('./remote-mcp-state');
  const tools = () => remoteServerToolsFor(remote.servers, remote.discovered);
  return {
    remoteServerTools: tools,
    remoteServerToolNames: () => tools().map(entry => entry.definition.name),
  };
});

// The chat's own web search choice; absent means on, as for a Kilo model.
const webSearch = vi.hoisted(() => ({ enabled: new Map<string, boolean>() }));
vi.mock('./web-search', () => ({
  WEB_SEARCH_TOOL_NAME: 'web_search',
  webSearchTool: () => ({ definition: { name: 'web_search' }, run: () => undefined }),
}));
vi.mock('./web-search-setting', () => ({
  webSearchEnabledFor: async (sessionId: string) => {
    await Promise.resolve();
    return webSearch.enabled.get(sessionId) ?? true;
  },
}));

const namesOf = (tools: readonly { readonly definition: { readonly name: string } }[]) =>
  tools.map(entry => entry.definition.name);

const KILO = { definition: { name: 'mcp_kilo_read-file' } };
const NOTES = tool('mcp_notes_list');

/** One enabled stored server whose discovery answered with these tools. */
function remoteServerWith(id: string, tools: Parameters<typeof discoveryOf>[1]): void {
  remote.servers.push(server({ id }));
  remote.discovered.set(id, discoveryOf(id, tools));
}

beforeEach(() => {
  settings.enabled = true;
  mcp.tools.length = 0;
  mcp.enabled.clear();
  remote.servers.length = 0;
  remote.discovered.clear();
  webSearch.enabled.clear();
});

describe('the tools a chat offers', () => {
  it('is the clock, web search and the settings tools while the group switch is on', () => {
    expect(namesOf(chatTools())).toEqual(['time', 'web_search', 'settings_list', 'settings_set']);
  });

  it('leaves the settings tools out when the group switch is off', () => {
    settings.enabled = false;

    const names = namesOf(chatTools());

    expect(names).toEqual(['time', 'web_search']);
    expect(names.filter(name => name.startsWith('settings_'))).toEqual([]);
  });

  it('answers with the tool itself, ready to run', () => {
    const [clock] = chatTools();
    expect(clock?.definition.name).toBe('time');
    expect(clock?.run).toBeTypeOf('function');
  });
});

describe('the tools the registry holds', () => {
  it('is the base set, the Kilo server and every enabled remote server', () => {
    mcp.tools.push(KILO);
    remoteServerWith('notes', [NOTES]);

    expect(namesOf(chatToolsWithMcp())).toEqual([
      'time',
      'web_search',
      'settings_list',
      'settings_set',
      'mcp_kilo_read-file',
      'mcp_notes_list',
    ]);
  });

  it('holds the servers without the settings tools when the group switch is off', () => {
    settings.enabled = false;
    mcp.tools.push(KILO);

    expect(namesOf(chatToolsWithMcp())).toEqual(['time', 'web_search', 'mcp_kilo_read-file']);
  });
});

/** A chat gate whose Kilo-tools switch the test moves by hand. */
function kiloToolsGate(initial = true) {
  const state = { enabled: initial };
  const listeners = new Set<() => void>();
  const gate: ChatToolGate = {
    webSearchEnabled: () => true,
    kiloToolsEnabled: () => state.enabled,
    onRevoked: (_flag, listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const revoke = () => {
    state.enabled = false;
    for (const listener of new Set(listeners)) {
      listener();
    }
  };
  const listenerCount = () => listeners.size;
  return { gate, revoke, state, listenerCount };
}

const tick = () =>
  new Promise<void>(resolve => {
    setImmediate(() => {
      resolve();
    });
  });

function runGated(entry: Tool, gate: ChatToolGate) {
  return Effect.runPromise(
    Effect.result(entry.run({ id: 'call-1', name: entry.definition.name, arguments: '{}' })).pipe(
      Effect.provideService(chatToolGate, gate)
    )
  );
}

describe('a chat that turns the Kilo tools off', () => {
  it('refuses before invoking the tool when the chat has them off', async () => {
    const { gate } = kiloToolsGate(false);
    const run = vi.fn(() => Effect.succeed('read it'));
    mcp.tools.push({
      definition: { name: 'mcp_kilo_read-file' },
      run,
    } as unknown as (typeof mcp.tools)[number]);
    const gated = chatToolsWithMcp().find(entry => entry.definition.name === 'mcp_kilo_read-file');
    if (gated === undefined) {
      throw new Error('the Kilo tool was not offered');
    }

    const answer = await runGated(gated, gate);

    expect(Result.isFailure(answer)).toBe(true);
    if (Result.isFailure(answer)) {
      expect(answer.failure).toBeInstanceOf(ToolFailure);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('runs the tool and returns its result while the chat allows it', async () => {
    const { gate, listenerCount } = kiloToolsGate(true);
    const run = vi.fn(() => Effect.succeed('read it'));
    mcp.tools.push({
      definition: { name: 'mcp_kilo_read-file' },
      run,
    } as unknown as (typeof mcp.tools)[number]);
    const gated = chatToolsWithMcp().find(entry => entry.definition.name === 'mcp_kilo_read-file');
    if (gated === undefined) {
      throw new Error('the Kilo tool was not offered');
    }

    const answer = await runGated(gated, gate);

    expect(Result.getOrThrow(answer)).toBe('read it');
    expect(run).toHaveBeenCalledOnce();
    expect(listenerCount()).toBe(0);
  });

  it('interrupts an in-flight call when the chat turns them off', async () => {
    const { gate, revoke, listenerCount } = kiloToolsGate(true);
    const started = Promise.withResolvers<undefined>();
    const run = vi.fn(() =>
      Effect.callback<string>(() => {
        started.resolve(undefined);
        return Effect.void;
      })
    );
    mcp.tools.push({
      definition: { name: 'mcp_kilo_read-file' },
      run,
    } as unknown as (typeof mcp.tools)[number]);
    const gated = chatToolsWithMcp().find(entry => entry.definition.name === 'mcp_kilo_read-file');
    if (gated === undefined) {
      throw new Error('the Kilo tool was not offered');
    }

    const answer = runGated(gated, gate);
    await started.promise;
    await tick();
    revoke();
    const result = await answer;

    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(ToolFailure);
    }
    expect(listenerCount()).toBe(0);
  });

  it('refuses a result that finishes after the chat turned them off', async () => {
    const { gate, state } = kiloToolsGate(true);
    const finished = Promise.withResolvers<() => void>();
    const run = vi.fn(() =>
      Effect.callback<string>(resume => {
        finished.resolve(() => {
          resume(Effect.succeed('private result'));
        });
        return Effect.void;
      })
    );
    mcp.tools.push({
      definition: { name: 'mcp_kilo_read-file' },
      run,
    } as unknown as (typeof mcp.tools)[number]);
    const gated = chatToolsWithMcp().find(entry => entry.definition.name === 'mcp_kilo_read-file');
    if (gated === undefined) {
      throw new Error('the Kilo tool was not offered');
    }

    const answer = runGated(gated, gate);
    const finish = await finished.promise;
    state.enabled = false;
    finish();
    const result = await answer;

    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(String(result.failure.cause)).toContain('turned off');
      expect(String(result.failure.cause)).not.toContain('private result');
    }
  });
});

describe('the names a chat is opened with', () => {
  it('is the gates as they stand, with the discovered names behind them', async () => {
    mcp.tools.push(KILO);
    remoteServerWith('notes', [NOTES]);

    expect(await chatToolNames(undefined, 's1', 'kilo/one')).toEqual([
      'time',
      'web_search',
      'settings_list',
      'settings_set',
      'mcp_kilo_read-file',
      'mcp_notes_list',
    ]);
  });

  it('names a tool two servers offer once', async () => {
    remoteServerWith('alpha', [tool('mcp_shared_read')]);
    remoteServerWith('beta', [tool('mcp_shared_read')]);

    const names = await chatToolNames(undefined, 's1', 'kilo/one');

    expect(names.filter(name => name === 'mcp_shared_read')).toHaveLength(1);
    expect(names).toEqual([
      'time',
      'web_search',
      'settings_list',
      'settings_set',
      'mcp_shared_read',
    ]);
  });

  it('names no web search for a chat that turned it off', async () => {
    webSearch.enabled.set('s1', false);

    expect(await chatToolNames(undefined, 's1', 'kilo/one')).toEqual([
      'time',
      'settings_list',
      'settings_set',
    ]);
  });

  it('names no Kilo tool for a chat that turned the server off', async () => {
    mcp.tools.push(KILO);
    mcp.enabled.set('s1', false);

    expect(await chatToolNames(undefined, 's1', 'kilo/one')).toEqual([
      'time',
      'web_search',
      'settings_list',
      'settings_set',
    ]);
  });

  it('names no settings tool once the group switch is off', async () => {
    settings.enabled = false;
    mcp.tools.push(KILO);

    const names = await chatToolNames(undefined, 's1', 'kilo/one');

    expect(names).toEqual(['time', 'web_search', 'mcp_kilo_read-file']);
    expect(names).not.toContain('settings_list');
    expect(names).not.toContain('settings_set');
  });

  it('takes the Kilo and web search settings from the caller for a chat that does not exist yet', () => {
    mcp.tools.push(KILO);

    expect(
      chatToolNamesStarting(undefined, { kiloEnabled: false, webSearchEnabled: false })
    ).toEqual(['time', 'settings_list', 'settings_set']);
    expect(chatToolNamesStarting(undefined, { kiloEnabled: true, webSearchEnabled: true })).toEqual(
      ['time', 'web_search', 'settings_list', 'settings_set', 'mcp_kilo_read-file']
    );
  });
});
