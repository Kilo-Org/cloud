import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as Config from '@/lib/config';
import type * as UtsContracts from '@kilocode/uts-contracts';

// config.ts evaluates its values at import: it needs the baked extra, and the
// URL contract runs over the required keys. The mock reads `state.extra` when
// config.ts loads, so each case sets it before the dynamic import.
const state = vi.hoisted(() => ({ extra: undefined as Record<string, unknown> | undefined }));

vi.mock('expo-constants', () => ({
  default: {
    get expoConfig() {
      return { extra: state.extra };
    },
  },
}));

const REQUIRED_EXTRA = {
  apiBaseUrl: 'https://api.kilo.ai',
  webBaseUrl: 'https://app.kilo.ai',
  cloudAgentWsUrl: 'wss://cloud-agent-next.kilosessions.ai',
  sessionIngestWsUrl: 'wss://ingest.kilosessions.ai',
  appsFlyerDevKey: 'apps-flyer-dev-key',
  appsFlyerAppId: 'apps-flyer-app-id',
  eventServiceUrl: 'https://events.kiloapps.io',
  notificationsUrl: 'https://notifications.kiloapps.io',
  posthogApiKey: 'posthog-key',
};

const PRODUCTION_MCP_URL = 'https://mcp.kiloapps.io';

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('__DEV__', false);
  vi.stubEnv('EXPO_PUBLIC_SESSION_SYNC_URL', undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// vitest.setup.ts stubs '@/lib/config' for every pure suite, so a plain import
// returns the stub. importActual loads the real module over the mocked extra.
async function mcpUrl(): Promise<string | undefined> {
  const config = await vi.importActual<typeof Config>('@/lib/config');
  return config.KILO_MCP_URL;
}

describe('KILO_MCP_URL', () => {
  it('resolves the public Kilo MCP server in a production build with no override', async () => {
    state.extra = { ...REQUIRED_EXTRA, isProductionBuild: true };
    await expect(mcpUrl()).resolves.toBe(PRODUCTION_MCP_URL);
  });

  it('stays undefined outside a production build with no override', async () => {
    state.extra = { ...REQUIRED_EXTRA, isProductionBuild: false };
    await expect(mcpUrl()).resolves.toBeUndefined();
  });

  it('rejects an insecure KILO_MCP_URL override in a production build', async () => {
    state.extra = {
      ...REQUIRED_EXTRA,
      isProductionBuild: true,
      kiloMcpUrl: 'http://localhost:8815',
    };
    await expect(mcpUrl()).rejects.toThrow(/scheme/);
  });

  it('accepts the local KILO_MCP_URL override in a development bundle', async () => {
    vi.stubGlobal('__DEV__', true);
    state.extra = {
      ...REQUIRED_EXTRA,
      kiloMcpUrl: 'http://localhost:8815',
    };
    await expect(mcpUrl()).resolves.toBe('http://localhost:8815');
  });

  it('derives the production fallback from KILO_MCP_PUBLIC_ORIGIN', async () => {
    const sentinelOrigin = 'https://sentinel-mcp.example';
    vi.stubGlobal('__DEV__', true);
    state.extra = { ...REQUIRED_EXTRA, isProductionBuild: true };
    vi.doMock('@kilocode/uts-contracts', async importOriginal => ({
      ...(await importOriginal<typeof UtsContracts>()),
      KILO_MCP_PUBLIC_ORIGIN: sentinelOrigin,
    }));
    try {
      await expect(mcpUrl()).resolves.toBe(sentinelOrigin);
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });
});

describe('IS_PRODUCTION_BUILD', () => {
  async function flag() {
    const config = await vi.importActual<typeof Config>('@/lib/config');
    return config.IS_PRODUCTION_BUILD;
  }

  it('is true for a production build', async () => {
    state.extra = { ...REQUIRED_EXTRA, isProductionBuild: true };
    await expect(flag()).resolves.toBe(true);
  });

  it('is false outside a production build', async () => {
    state.extra = { ...REQUIRED_EXTRA, isProductionBuild: false };
    await expect(flag()).resolves.toBe(false);
  });
});

describe('SESSION_SYNC_URL', () => {
  async function syncUrl() {
    const config = await vi.importActual<typeof Config>('@/lib/config');
    return config.SESSION_SYNC_URL;
  }

  it.each([undefined, 'https://session-sync.kiloapps.io', 'http://localhost:8817'])(
    'keeps release preview unavailable with relay override %s',
    async override => {
      if (override !== undefined) {
        vi.stubEnv('EXPO_PUBLIC_SESSION_SYNC_URL', override);
      }
      state.extra = { ...REQUIRED_EXTRA, isProductionBuild: true };
      await expect(syncUrl()).resolves.toBeUndefined();
    }
  );

  it('requires an explicit relay in a development bundle', async () => {
    vi.stubGlobal('__DEV__', true);
    state.extra = REQUIRED_EXTRA;
    await expect(syncUrl()).resolves.toBeUndefined();
  });

  it('accepts the local relay in a development bundle', async () => {
    vi.stubGlobal('__DEV__', true);
    vi.stubEnv('EXPO_PUBLIC_SESSION_SYNC_URL', 'http://localhost:8817');
    state.extra = REQUIRED_EXTRA;
    await expect(syncUrl()).resolves.toBe('http://localhost:8817');
  });

  it('rejects unsupported development relay schemes', async () => {
    vi.stubGlobal('__DEV__', true);
    vi.stubEnv('EXPO_PUBLIC_SESSION_SYNC_URL', 'file:///native-preview');
    state.extra = REQUIRED_EXTRA;
    await expect(syncUrl()).rejects.toThrow('Invalid scheme');
  });
});

describe('production host contract', () => {
  function loadConfig(): Promise<unknown> {
    vi.resetModules();
    return vi.importActual('@/lib/config');
  }

  it('rejects a non-allowlisted host in a production build', async () => {
    state.extra = {
      ...REQUIRED_EXTRA,
      apiBaseUrl: 'https://evil.example.com',
      isProductionBuild: true,
    };

    await expect(loadConfig()).rejects.toThrow(/outside the allowlist/);
  });

  it('loads a non-production build with the same host', async () => {
    state.extra = {
      ...REQUIRED_EXTRA,
      apiBaseUrl: 'https://evil.example.com',
      isProductionBuild: false,
    };

    await expect(loadConfig()).resolves.toBeDefined();
  });
});
