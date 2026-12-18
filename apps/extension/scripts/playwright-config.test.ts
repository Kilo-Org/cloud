import { describe, expect, it, vi } from 'vitest';

const NAMES = ['CI', 'EXTENSION_LOCAL_BACKEND_E2E'] as const;

const loadConfig = async (env: Record<string, string | undefined>) => {
  const saved = new Map<string, string | undefined>();
  for (const name of NAMES) {
    saved.set(name, process.env[name]);
  }
  try {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    vi.resetModules();
    const { default: config } = await import('../playwright.config');
    return config;
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
};

describe('playwright config', () => {
  it('parallelizes workers in CI and local runs', async () => {
    const ci = await loadConfig({ CI: 'true', EXTENSION_LOCAL_BACKEND_E2E: undefined });
    expect(ci.fullyParallel).toBe(true);
    expect(ci.workers).toBe('50%');

    const local = await loadConfig({ CI: undefined, EXTENSION_LOCAL_BACKEND_E2E: undefined });
    expect(local.fullyParallel).toBe(true);
    expect(local.workers).toBe('50%');
  });

  it('keeps local-backend live runs serial', async () => {
    const config = await loadConfig({ CI: 'true', EXTENSION_LOCAL_BACKEND_E2E: '1' });
    expect(config.fullyParallel).toBe(false);
    expect(config.workers).toBe(1);
  });
});
