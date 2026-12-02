import { Effect } from 'effect';
import { ModelClient, said, ToolRegistry } from '@kilocode/harness-sdk';
import { describe, expect, it, vi } from 'vitest';

import { layerChatGateway, layerToolsFor, modelFactsFor } from './layers';

// The catalog is read here without the device plugins the runtime builds around
// it, so the ones that only exist on a device are stubbed.
vi.mock('expo-crypto', () => ({ getRandomBytes: (count: number) => new Uint8Array(count) }));
vi.mock('@kilocode/harness-sdk/plugins/store/expo', () => ({ layerExpoStore: () => undefined }));
const auth = vi.hoisted(() => ({
  managed: false,
  legacy: vi.fn(),
  scoped: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
}));
vi.mock('@/lib/auth/token-owner', () => ({
  getAuthTokenForRequest: auth.legacy,
  usesManagedMobileCredential: () => auth.managed,
}));
vi.mock('@/lib/auth/token-issuer', () => ({
  get MOBILE_USES_UTS() {
    return auth.managed;
  },
}));
vi.mock('@/lib/auth/uts-session', () => ({ mobileAccessToken: auth.scoped }));
vi.mock('expo/fetch', () => ({ fetch: auth.fetch }));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: vi.fn() } }));
vi.mock('./web-search-setting', () => ({
  webSearchEnabledFor: async () => {
    await Promise.resolve();
    return true;
  },
}));
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'http://localhost:4700',
  WEB_BASE_URL: 'http://localhost:3000',
}));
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

it('streams a hosted Kilo turn from the scoped gateway without consulting legacy credentials', async () => {
  auth.managed = true;
  try {
    auth.scoped.mockResolvedValue('scoped-fixture');
    auth.fetch.mockResolvedValue(
      new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"Scoped answer"},"finish_reason":null}]}\n\n' +
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      )
    );
    const result = await Effect.runPromise(
      Effect.gen(function* ask() {
        const gateway = yield* ModelClient;
        return yield* said(
          gateway.stream({
            model: 'fixture-model',
            maxTokens: 20,
            prompt: {
              system: [],
              messages: [
                { role: 'user', cache: false, parts: [{ kind: 'text', text: 'Question' }] },
              ],
            },
          })
        );
      }).pipe(Effect.provide(layerChatGateway({ kind: 'personal' })))
    );
    expect(result).toBe('Scoped answer');
    expect(auth.fetch).toHaveBeenCalledExactlyOnceWith(
      'http://localhost:3010/api/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        headers: expect.objectContaining({
          authorization: 'Bearer scoped-fixture',
          'X-KILOCODE-FEATURE': 'mobile-chat',
        }),
      })
    );
    expect(auth.scoped).toHaveBeenCalledExactlyOnceWith(
      'kilo-gateway:inference',
      'http://localhost:3010',
      0
    );
    expect(auth.legacy).not.toHaveBeenCalled();
  } finally {
    auth.managed = false;
  }
});
