import type * as NodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const WARM_VITE_CACHE_ROOT = '/home/runner/actions-runner/_work/.kwf-jest-cache';

const fsState = vi.hoisted(() => ({
  exists: false,
  writable: true,
  lowSpace: false,
}));

vi.mock('@cloudflare/vitest-plugin', () => ({
  cloudflareTest: () => ({ name: 'cloudflare-test-stub' }),
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof NodeFs>();
  const isWarmRoot = (path: unknown) => path === WARM_VITE_CACHE_ROOT;
  return {
    ...actual,
    existsSync: ((path: Parameters<typeof actual.existsSync>[0]) =>
      isWarmRoot(path) ? fsState.exists : actual.existsSync(path)) as typeof actual.existsSync,
    accessSync: ((path: Parameters<typeof actual.accessSync>[0], mode?: number) => {
      if (!isWarmRoot(path)) {
        return mode === undefined ? actual.accessSync(path) : actual.accessSync(path, mode);
      }
      if (!fsState.writable) throw new Error('EACCES');
    }) as typeof actual.accessSync,
    statfsSync: ((path: Parameters<typeof actual.statfsSync>[0]) => {
      if (!isWarmRoot(path)) return actual.statfsSync(path);
      return {
        blocks: 100,
        bavail: fsState.lowSpace ? 10 : 50,
      } as ReturnType<typeof actual.statfsSync>;
    }) as typeof actual.statfsSync,
  };
});

const ENV_KEYS = ['KWF_WARM_RUNNER', 'RUNNER_NAME', 'CLOUD_AGENT_VITE_CACHE_SUFFIX'] as const;
let savedEnv: Record<string, string | undefined>;

async function resolveCacheDir(): Promise<string | undefined> {
  vi.resetModules();
  const mod = await import('../../vitest.workers.config');
  return (mod.default as { cacheDir?: string }).cacheDir;
}

describe('vitest workers config cacheDir', () => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    fsState.exists = false;
    fsState.writable = true;
    fsState.lowSpace = false;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    vi.resetModules();
  });

  it('uses a lane-specific directory under tmpdir for a non-warm runner', async () => {
    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';
    expect(await resolveCacheDir()).toBe(join(tmpdir(), 'vite-cloud-agent-next-lane-a'));

    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-b';
    expect(await resolveCacheDir()).toBe(join(tmpdir(), 'vite-cloud-agent-next-lane-b'));
  });

  it('leaves cacheDir unset when no warm cache is available and no suffix is set', async () => {
    expect(await resolveCacheDir()).toBeUndefined();

    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '';
    expect(await resolveCacheDir()).toBeUndefined();
  });

  it('falls back to the lane directory when the warm cache root is missing', async () => {
    process.env.KWF_WARM_RUNNER = '1';
    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';
    fsState.exists = false;
    expect(await resolveCacheDir()).toBe(join(tmpdir(), 'vite-cloud-agent-next-lane-a'));
  });

  it('falls back to the lane directory when the warm cache root is unwritable', async () => {
    process.env.RUNNER_NAME = 'kwf-spot-runner-1';
    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';
    fsState.exists = true;
    fsState.writable = false;
    expect(await resolveCacheDir()).toBe(join(tmpdir(), 'vite-cloud-agent-next-lane-a'));
  });

  it('falls back to the lane directory when the warm cache root has low free space', async () => {
    process.env.KWF_WARM_RUNNER = '1';
    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';
    fsState.exists = true;
    fsState.lowSpace = true;
    expect(await resolveCacheDir()).toBe(join(tmpdir(), 'vite-cloud-agent-next-lane-a'));
  });

  it('uses the warm cache root with the lane suffix when reachable', async () => {
    process.env.KWF_WARM_RUNNER = '1';
    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';
    fsState.exists = true;
    expect(await resolveCacheDir()).toBe(`${WARM_VITE_CACHE_ROOT}/vite-cloud-agent-next-lane-a`);

    delete process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX;
    expect(await resolveCacheDir()).toBe(`${WARM_VITE_CACHE_ROOT}/vite-cloud-agent-next`);
  });
});
