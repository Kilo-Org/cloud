import type { Config } from 'jest';

jest.mock('@useblacksmith/jest', () => ({
  withBlacksmith: jest.fn((config: Config) => config),
}));

async function loadJestConfig(env: {
  CI?: string;
  GITHUB_ACTIONS?: string;
  BLACKSMITH_TEST_SELECTION?: string;
}): Promise<Config> {
  const saved: Record<string, string | undefined> = {
    CI: process.env.CI,
    GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
    BLACKSMITH_TEST_SELECTION: process.env.BLACKSMITH_TEST_SELECTION,
  };

  try {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }

    let loaded: Config | undefined;
    await jest.isolateModulesAsync(async () => {
      const mod = (await import('../../../jest.config')) as { default: Config };
      loaded = mod.default;
    });
    if (!loaded) {
      throw new Error('Failed to load apps/web Jest config');
    }
    return loaded;
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe('apps/web jest.config', () => {
  it('sets a 15s testTimeout in CI and preserves the 5s local default', async () => {
    const ciConfig = await loadJestConfig({
      CI: 'true',
      GITHUB_ACTIONS: undefined,
      BLACKSMITH_TEST_SELECTION: '0',
    });
    const localConfig = await loadJestConfig({
      CI: undefined,
      GITHUB_ACTIONS: undefined,
      BLACKSMITH_TEST_SELECTION: '0',
    });

    expect(ciConfig.testTimeout).toBe(15_000);
    expect(localConfig.testTimeout).toBe(5_000);
  });
});
