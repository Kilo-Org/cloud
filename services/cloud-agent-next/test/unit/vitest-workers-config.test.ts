import type * as NodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const WARM_VITE_CACHE_ROOT = '/home/runner/actions-runner/_work/.kwf-jest-cache';
const NATIVE_TRANSFORM_CACHE_ROOT = '/cache/kwf-transforms';

const fsState = vi.hoisted(() => ({
  exists: false,
  writable: true,
  lowSpace: false,
  nativeRootExists: false,
  nativeRootWritable: true,
  nativeRootSymlink: false,
  nativeLowSpace: false,
  nativeFamilyExists: false,
  nativeFamilyWritable: true,
  nativeFamilySymlink: false,
}));

vi.mock('@cloudflare/vitest-plugin', () => ({
  cloudflareTest: () => ({ name: 'cloudflare-test-stub' }),
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof NodeFs>();
  const isWarmRoot = (path: unknown) => path === WARM_VITE_CACHE_ROOT;
  const isNativeRoot = (path: unknown) => path === NATIVE_TRANSFORM_CACHE_ROOT;
  const isNativeFamily = (path: unknown) =>
    typeof path === 'string' && path.startsWith(`${NATIVE_TRANSFORM_CACHE_ROOT}/`);
  const missing = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const virtualEntry = (symlink: boolean) =>
    ({
      isSymbolicLink: () => symlink,
      isDirectory: () => !symlink,
      isFile: () => false,
    }) as ReturnType<typeof actual.lstatSync>;
  return {
    ...actual,
    existsSync: ((path: Parameters<typeof actual.existsSync>[0]) =>
      isWarmRoot(path) ? fsState.exists : actual.existsSync(path)) as typeof actual.existsSync,
    lstatSync: ((path: Parameters<typeof actual.lstatSync>[0]) => {
      if (isNativeRoot(path)) {
        if (!fsState.nativeRootExists) throw missing();
        return virtualEntry(fsState.nativeRootSymlink);
      }
      if (isNativeFamily(path)) {
        if (!fsState.nativeFamilyExists) throw missing();
        return virtualEntry(fsState.nativeFamilySymlink);
      }
      return actual.lstatSync(path);
    }) as typeof actual.lstatSync,
    accessSync: ((path: Parameters<typeof actual.accessSync>[0], mode?: number) => {
      if (isWarmRoot(path)) {
        if (!fsState.writable) throw new Error('EACCES');
        return;
      }
      if (isNativeRoot(path)) {
        if (!fsState.nativeRootExists) throw missing();
        if (!fsState.nativeRootWritable) throw new Error('EACCES');
        return;
      }
      if (isNativeFamily(path)) {
        if (!fsState.nativeFamilyExists) throw missing();
        if (!fsState.nativeFamilyWritable) throw new Error('EACCES');
        return;
      }
      if (mode === undefined) return actual.accessSync(path);
      return actual.accessSync(path, mode);
    }) as typeof actual.accessSync,
    statfsSync: ((path: Parameters<typeof actual.statfsSync>[0]) => {
      if (isNativeRoot(path)) {
        if (!fsState.nativeRootExists) throw missing();
        return {
          blocks: 100,
          bavail: fsState.nativeLowSpace ? 10 : 50,
        } as ReturnType<typeof actual.statfsSync>;
      }
      if (!isWarmRoot(path)) return actual.statfsSync(path);
      return {
        blocks: 100,
        bavail: fsState.lowSpace ? 10 : 50,
      } as ReturnType<typeof actual.statfsSync>;
    }) as typeof actual.statfsSync,
  };
});

const ENV_KEYS = [
  'KWF_WARM_RUNNER',
  'RUNNER_NAME',
  'CLOUD_AGENT_VITE_CACHE_SUFFIX',
  'KWF_NATIVE',
  'KWF_TRANSFORM_CACHE_DIR',
] as const;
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
    fsState.nativeRootExists = false;
    fsState.nativeRootWritable = true;
    fsState.nativeRootSymlink = false;
    fsState.nativeLowSpace = false;
    fsState.nativeFamilyExists = false;
    fsState.nativeFamilyWritable = true;
    fsState.nativeFamilySymlink = false;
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

  it('ignores the native root unless KWF_NATIVE is 1', async () => {
    fsState.nativeRootExists = true;
    fsState.exists = true;
    process.env.KWF_WARM_RUNNER = '1';
    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';
    expect(await resolveCacheDir()).toBe(`${WARM_VITE_CACHE_ROOT}/vite-cloud-agent-next-lane-a`);
  });

  it('uses distinct suffixed directories under the native root when KWF_NATIVE is 1', async () => {
    process.env.KWF_NATIVE = '1';
    fsState.nativeRootExists = true;
    expect(await resolveCacheDir()).toBe(`${NATIVE_TRANSFORM_CACHE_ROOT}/vite-cloud-agent-next`);

    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';
    expect(await resolveCacheDir()).toBe(
      `${NATIVE_TRANSFORM_CACHE_ROOT}/vite-cloud-agent-next-lane-a`
    );

    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-b';
    expect(await resolveCacheDir()).toBe(
      `${NATIVE_TRANSFORM_CACHE_ROOT}/vite-cloud-agent-next-lane-b`
    );
  });

  it('prefers the native root over the legacy warm cache when active', async () => {
    process.env.KWF_NATIVE = '1';
    process.env.KWF_WARM_RUNNER = '1';
    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';
    fsState.exists = true;
    fsState.nativeRootExists = true;
    expect(await resolveCacheDir()).toBe(
      `${NATIVE_TRANSFORM_CACHE_ROOT}/vite-cloud-agent-next-lane-a`
    );
  });

  it('accepts an existing writable native family directory', async () => {
    process.env.KWF_NATIVE = '1';
    fsState.nativeRootExists = true;
    fsState.nativeFamilyExists = true;
    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';
    expect(await resolveCacheDir()).toBe(
      `${NATIVE_TRANSFORM_CACHE_ROOT}/vite-cloud-agent-next-lane-a`
    );
  });

  it('falls back when the native transform root is missing', async () => {
    process.env.KWF_NATIVE = '1';
    fsState.nativeRootExists = false;
    expect(await resolveCacheDir()).toBeUndefined();

    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';
    expect(await resolveCacheDir()).toBe(join(tmpdir(), 'vite-cloud-agent-next-lane-a'));
  });

  it('falls back when the native transform root is a symlink or unwritable', async () => {
    process.env.KWF_NATIVE = '1';
    fsState.nativeRootExists = true;
    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';

    fsState.nativeRootSymlink = true;
    expect(await resolveCacheDir()).toBe(join(tmpdir(), 'vite-cloud-agent-next-lane-a'));

    fsState.nativeRootSymlink = false;
    fsState.nativeRootWritable = false;
    expect(await resolveCacheDir()).toBe(join(tmpdir(), 'vite-cloud-agent-next-lane-a'));

    delete process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX;
    expect(await resolveCacheDir()).toBeUndefined();
  });

  it('falls back when the native transform root has low free space', async () => {
    process.env.KWF_NATIVE = '1';
    fsState.nativeRootExists = true;
    fsState.nativeLowSpace = true;
    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';
    expect(await resolveCacheDir()).toBe(join(tmpdir(), 'vite-cloud-agent-next-lane-a'));
  });

  it('falls back when the native family directory is a symlink or unwritable', async () => {
    process.env.KWF_NATIVE = '1';
    fsState.nativeRootExists = true;
    fsState.nativeFamilyExists = true;
    process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX = '-lane-a';

    fsState.nativeFamilySymlink = true;
    expect(await resolveCacheDir()).toBe(join(tmpdir(), 'vite-cloud-agent-next-lane-a'));

    fsState.nativeFamilySymlink = false;
    fsState.nativeFamilyWritable = false;
    expect(await resolveCacheDir()).toBe(join(tmpdir(), 'vite-cloud-agent-next-lane-a'));
  });
});

describe('vitest workers config sequencer', () => {
  it('uses the duration-weighted workers sequencer', async () => {
    vi.resetModules();
    const [configModule, sequencerModule] = await Promise.all([
      import('../../vitest.workers.config'),
      import('../../vitest-workers-sequencer'),
    ]);
    const config = configModule.default as {
      test?: { sequence?: { sequencer?: unknown } };
    };
    expect(config.test?.sequence?.sequencer).toBe(sequencerModule.WorkersTimingSequencer);
  });
});
