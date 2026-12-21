/* eslint-disable import/no-nodejs-modules, promise/avoid-new -- exercises deferred startup interruption and temporary profile cleanup. */
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createShutdownSignal, runDebugChrome } from './debug-chrome';

const createProfileDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'kilo-debug-test-'));
  await writeFile(join(dir, 'Preferences'), '{}');
  return dir;
};

const recreateProfileDir = async (dir: string): Promise<void> => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'Preferences'), '{}');
};

describe('chrome debug startup shutdown handling', () => {
  it('does not start startup steps when shutdown was already requested', async () => {
    const shutdown = createShutdownSignal();
    shutdown.request();
    const accessManifest = vi.fn(() => Promise.resolve());
    const createUserDataDir = vi.fn(() => Promise.resolve('/unused'));
    const startFixtureServer = vi.fn(() =>
      Promise.resolve({
        close: () => Promise.resolve(),
        url: 'https://example.test',
      })
    );
    const launchContext = vi.fn(() => Promise.reject(new Error('launch should not run')));

    await expect(
      runDebugChrome({
        accessManifest,
        createUserDataDir,
        extensionPath: '/extension',
        launchContext,
        log: () => {},
        shutdown: shutdown.promise,
        startFixtureServer,
      })
    ).rejects.toThrow('interrupted by shutdown signal');

    expect(accessManifest).not.toHaveBeenCalled();
    expect(createUserDataDir).not.toHaveBeenCalled();
    expect(startFixtureServer).not.toHaveBeenCalled();
    expect(launchContext).not.toHaveBeenCalled();
  });

  it('closes a context that finishes launching after shutdown interrupts startup', async () => {
    const shutdown = createShutdownSignal();
    const userDataDir = await createProfileDir();
    const contextClosed = createShutdownSignal();
    let launchStartedResolve: () => void = () => {};
    const launchStarted = new Promise<void>(resolve => {
      launchStartedResolve = resolve;
    });
    let contextCloseCalls = 0;
    const context = {
      close: vi.fn(async () => {
        contextCloseCalls += 1;
        await Promise.resolve();
        await recreateProfileDir(userDataDir);
        contextClosed.request();
      }),
      newPage: vi.fn(() => Promise.reject(new Error('unexpected page'))),
      serviceWorkers: vi.fn(() => []),
      waitForEvent: vi.fn(() => Promise.reject(new Error('unexpected event'))),
    };
    let resolveLaunchContext: (value: typeof context) => void = () => {};

    const run = runDebugChrome({
      accessManifest: () => Promise.resolve(),
      createUserDataDir: () => Promise.resolve(userDataDir),
      extensionPath: '/extension',
      launchContext: () => {
        const pending = new Promise<typeof context>(resolve => {
          resolveLaunchContext = resolve;
        });
        launchStartedResolve();
        return pending;
      },
      log: () => {},
      shutdown: shutdown.promise,
      startFixtureServer: () =>
        Promise.resolve({
          close: async () => {
            await Promise.resolve();
          },
          url: 'https://example.test',
        }),
    });

    await launchStarted;
    shutdown.request();
    await expect(run).rejects.toThrow('interrupted by shutdown signal');

    resolveLaunchContext(context);
    await contextClosed.promise;
    expect(contextCloseCalls).toBe(1);
    expect(context.newPage).not.toHaveBeenCalled();
    await vi.waitFor(async () => {
      await expect(access(userDataDir)).rejects.toThrow('ENOENT');
    });
  });

  it('removes a late profile even when closing the late context fails', async () => {
    const shutdown = createShutdownSignal();
    const userDataDir = await createProfileDir();
    const contextClosed = createShutdownSignal();
    let launchStartedResolve: () => void = () => {};
    const launchStarted = new Promise<void>(resolve => {
      launchStartedResolve = resolve;
    });
    const context = {
      close: vi.fn(async () => {
        await Promise.resolve();
        await recreateProfileDir(userDataDir);
        contextClosed.request();
        throw new Error('context close failed');
      }),
      newPage: vi.fn(() => Promise.reject(new Error('unexpected page'))),
      serviceWorkers: vi.fn(() => []),
      waitForEvent: vi.fn(() => Promise.reject(new Error('unexpected event'))),
    };
    let resolveLaunchContext: (value: typeof context) => void = () => {};

    const run = runDebugChrome({
      accessManifest: () => Promise.resolve(),
      createUserDataDir: () => Promise.resolve(userDataDir),
      extensionPath: '/extension',
      launchContext: () => {
        const pending = new Promise<typeof context>(resolve => {
          resolveLaunchContext = resolve;
        });
        launchStartedResolve();
        return pending;
      },
      log: () => {},
      shutdown: shutdown.promise,
      startFixtureServer: () =>
        Promise.resolve({
          close: async () => {
            await Promise.resolve();
          },
          url: 'https://example.test',
        }),
    });

    await launchStarted;
    shutdown.request();
    await expect(run).rejects.toThrow('interrupted by shutdown signal');

    resolveLaunchContext(context);
    await contextClosed.promise;
    await vi.waitFor(async () => {
      await expect(access(userDataDir)).rejects.toThrow('ENOENT');
    });
  });

  it('removes a late profile when the launch rejects after shutdown interrupts startup', async () => {
    const shutdown = createShutdownSignal();
    const userDataDir = await createProfileDir();
    let launchStartedResolve: () => void = () => {};
    const launchStarted = new Promise<void>(resolve => {
      launchStartedResolve = resolve;
    });
    let rejectLaunchContext: (error: Error) => void = () => {};

    const run = runDebugChrome({
      accessManifest: () => Promise.resolve(),
      createUserDataDir: () => Promise.resolve(userDataDir),
      extensionPath: '/extension',
      launchContext: () => {
        const pending = new Promise<never>((_resolve, reject) => {
          rejectLaunchContext = reject;
        });
        launchStartedResolve();
        return pending;
      },
      log: () => {},
      shutdown: shutdown.promise,
      startFixtureServer: () =>
        Promise.resolve({
          close: async () => {
            await Promise.resolve();
          },
          url: 'https://example.test',
        }),
    });

    await launchStarted;
    shutdown.request();
    await expect(run).rejects.toThrow('interrupted by shutdown signal');

    await recreateProfileDir(userDataDir);
    rejectLaunchContext(new Error('launch failed late'));
    await vi.waitFor(async () => {
      await expect(access(userDataDir)).rejects.toThrow('ENOENT');
    });
  });

  it('closes a fixture server that starts after shutdown interrupts startup', async () => {
    const shutdown = createShutdownSignal();
    const userDataDir = await createProfileDir();
    const fixtureClosed = createShutdownSignal();
    let fixtureStartedResolve: () => void = () => {};
    const fixtureStarted = new Promise<void>(resolve => {
      fixtureStartedResolve = resolve;
    });
    let resolveFixture: (value: { close: () => Promise<void>; url: string }) => void = () => {};
    const launchContext = vi.fn(() => Promise.reject(new Error('launch should not run')));

    const run = runDebugChrome({
      accessManifest: () => Promise.resolve(),
      createUserDataDir: () => Promise.resolve(userDataDir),
      extensionPath: '/extension',
      launchContext,
      log: () => {},
      shutdown: shutdown.promise,
      startFixtureServer: () => {
        const pending = new Promise<{ close: () => Promise<void>; url: string }>(resolve => {
          resolveFixture = resolve;
        });
        fixtureStartedResolve();
        return pending;
      },
    });

    await fixtureStarted;
    shutdown.request();
    await expect(run).rejects.toThrow('interrupted by shutdown signal');
    expect(launchContext).not.toHaveBeenCalled();

    resolveFixture({
      close: async () => {
        await Promise.resolve();
        fixtureClosed.request();
      },
      url: 'https://example.test',
    });
    await fixtureClosed.promise;
    await expect(access(userDataDir)).rejects.toThrow('ENOENT');
  });

  it('removes a profile directory that is created after shutdown interrupts startup', async () => {
    const shutdown = createShutdownSignal();
    const lateUserDataDir = await createProfileDir();
    let createStartedResolve: () => void = () => {};
    const createStarted = new Promise<void>(resolve => {
      createStartedResolve = resolve;
    });
    let resolveUserDataDir: (value: string) => void = () => {};
    const launchContext = vi.fn(() => Promise.reject(new Error('launch should not run')));
    const startFixtureServer = vi.fn(() =>
      Promise.resolve({
        close: () => Promise.resolve(),
        url: 'https://example.test',
      })
    );

    const run = runDebugChrome({
      accessManifest: () => Promise.resolve(),
      createUserDataDir: () => {
        const pending = new Promise<string>(resolve => {
          resolveUserDataDir = resolve;
        });
        createStartedResolve();
        return pending;
      },
      extensionPath: '/extension',
      launchContext,
      log: () => {},
      shutdown: shutdown.promise,
      startFixtureServer,
    });

    await createStarted;
    shutdown.request();
    await expect(run).rejects.toThrow('interrupted by shutdown signal');
    expect(startFixtureServer).not.toHaveBeenCalled();

    resolveUserDataDir(lateUserDataDir);
    await vi.waitFor(async () => {
      await expect(access(lateUserDataDir)).rejects.toThrow('ENOENT');
    });
  });
});
