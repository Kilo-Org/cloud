import { Effect } from 'effect';
import { ModelCatalog, ToolRegistry } from '@kilocode/harness-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { replaceGatewayModelCatalog } from './gateway-model-catalog';
import { layerCatalogFor, layerToolsFor, modelFactsFor } from './layers';

// The catalog is read here without the device plugins the runtime builds around
// it, so the ones that only exist on a device are stubbed.
vi.mock('expo-crypto', () => ({ getRandomBytes: (count: number) => new Uint8Array(count) }));
vi.mock('@kilocode/harness-sdk/plugins/store/expo', () => ({ layerExpoStore: () => undefined }));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: vi.fn() } }));
vi.mock('./web-search-setting', () => ({
  webSearchEnabledFor: async () => {
    await Promise.resolve();
    return true;
  },
}));
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'http://localhost:4700',
  WEB_BASE_URL: 'http://localhost:4700',
}));
vi.mock('./fetch', () => ({ chatFetch: () => undefined }));
vi.mock('./backend-store', () => ({ listChatBackends: () => [] }));
vi.mock('./backend-request', () => ({ backendHeaders: () => ({}) }));
vi.mock('./backend-transport', () => ({ assertBackendTransport: () => undefined }));
vi.mock('./local-models', () => ({ localModelProvider: () => undefined }));
vi.mock('@/lib/intl-cache', () => ({
  dateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: 'Europe/Amsterdam' }) }),
}));
// The settings tools are built from the app's settings registry and confirmed
// through a device dialog, and the remote servers' tools are discovered from
// the person's own servers; the registry's live view is what is under test.
vi.mock('@/lib/settings/registry', () => ({
  settingsService: () => ({ settings: [], read: () => undefined, write: () => undefined }),
}));
vi.mock('@/lib/settings/confirm', () => ({ confirmSettingChange: () => undefined }));
vi.mock('./settings-tools-switch', () => ({ isSettingsToolsEnabled: () => true }));
vi.mock('./remote-mcp', () => ({ remoteServerTools: () => [], remoteServerToolNames: () => [] }));
// The Kilo MCP tools are discovered while the app runs; what is under test is
// that the registry reads them when a session opens, not the discovery itself.
const mcp = vi.hoisted(() => ({
  tools: [] as { readonly definition: { readonly name: string } }[],
}));
vi.mock('./kilo-mcp', () => ({
  kiloMcpTools: () => mcp.tools,
  kiloMcpToolNames: () => mcp.tools.map(tool => tool.definition.name),
}));

beforeEach(() => {
  replaceGatewayModelCatalog(new Map());
});

describe('the shape a gateway model is asked over', () => {
  it('is chat_completions, which every provider the gateway relays speaks', () => {
    expect(modelFactsFor({ id: 'fake-deterministic' }).apiKinds).toEqual(['chat_completions']);
  });

  it('keeps the context window the gateway named for the model', () => {
    expect(modelFactsFor({ id: 'any', context_length: 200_000 })).toEqual({
      apiKinds: ['chat_completions'],
      contextWindow: 200_000,
    });
  });

  it('answers with a shape even when the gateway named no window', () => {
    expect(modelFactsFor({ id: 'unwindowed', context_length: null }).contextWindow).toBeUndefined();
  });
});

describe('the gateway catalog layer', () => {
  it('reads the context window from the chat organization scope', async () => {
    replaceGatewayModelCatalog(
      new Map([
        [undefined, [{ id: 'vendor/model', context_length: 128_000 }]],
        ['org-1', [{ id: 'vendor/model', context_length: 64_000 }]],
      ])
    );
    const factsFor = (organizationId: string | undefined) =>
      Effect.runPromise(
        Effect.gen(function* readFacts() {
          const catalog = yield* ModelCatalog;
          return yield* catalog.facts('vendor/model');
        }).pipe(Effect.provide(layerCatalogFor(organizationId)))
      );

    expect(await factsFor(undefined)).toEqual({
      apiKinds: ['chat_completions'],
      contextWindow: 128_000,
    });
    expect(await factsFor('org-1')).toEqual({
      apiKinds: ['chat_completions'],
      contextWindow: 64_000,
    });
    const org2Facts = await factsFor('org-2');
    expect(org2Facts.contextWindow).toBeUndefined();
  });
});

/**
 * A registry kept open, as a session keeps the one it opened with: the
 * returned accessor reads `tools` through that instance every time, so a tool
 * discovered after it was built has to appear without a new registry.
 */
const openRegistry = (): Promise<() => readonly string[]> =>
  Effect.runPromise(
    Effect.gen(function* held() {
      const registry = yield* ToolRegistry;
      return () => registry.tools.map(tool => tool.definition.name);
    }).pipe(Effect.provide(layerToolsFor()))
  );

describe('the tools the registry holds', () => {
  it('is a live view, so a tool discovered after the runtime was built is in it', async () => {
    mcp.tools.length = 0;
    const namesHeld = await openRegistry();
    const before = namesHeld();
    expect(before).not.toContain('mcp_kilo_read-file');

    mcp.tools.push({ definition: { name: 'mcp_kilo_read-file' } });

    expect(namesHeld()).toEqual([...before, 'mcp_kilo_read-file']);
  });
});
