/* eslint-disable import/no-nodejs-modules -- exercises temporary profile cleanup on disk. */
import { access, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createDebugCleanup, createShutdownSignal, runDebugChrome } from './debug-chrome';

const createProfileDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'kilo-debug-test-'));
  await writeFile(join(dir, 'Preferences'), '{}');
  return dir;
};

const extensionId = 'abcdefghijklmnop';
const serviceWorkerUrl = `chrome-extension://${extensionId}/service-worker.js`;

describe('chrome debug resource lifecycle', () => {
  it('validates the manifest before allocating the profile or fixture server', async () => {
    const createUserDataDir = vi.fn<() => Promise<string>>().mockResolvedValue('/unused');
    const startFixtureServer = vi.fn().mockResolvedValue({
      close: vi.fn<() => Promise<void>>().mockResolvedValue(void 0),
      url: 'http://127.0.0.1:1234',
    });
    const launchContext = vi.fn().mockRejectedValue(new Error('launch should not run'));

    await expect(
      runDebugChrome({
        accessManifest: () => Promise.reject(new Error('missing manifest')),
        createUserDataDir,
        extensionPath: '/extension',
        launchContext,
        log: () => {},
        shutdown: Promise.resolve(),
        startFixtureServer,
      })
    ).rejects.toThrow('missing manifest');

    expect(createUserDataDir).not.toHaveBeenCalled();
    expect(startFixtureServer).not.toHaveBeenCalled();
    expect(launchContext).not.toHaveBeenCalled();
  });

  it('closes allocated resources when browser startup fails', async () => {
    const userDataDir = await createProfileDir();
    const closed: string[] = [];
    const closeFixture = vi.fn(async () => {
      await Promise.resolve();
      closed.push('fixture');
    });

    await expect(
      runDebugChrome({
        accessManifest: () => Promise.resolve(),
        createUserDataDir: () => Promise.resolve(userDataDir),
        extensionPath: '/extension',
        launchContext: () => Promise.reject(new Error('launch failed')),
        log: () => {},
        shutdown: Promise.resolve(),
        startFixtureServer: () =>
          Promise.resolve({
            close: closeFixture,
            url: 'http://127.0.0.1:1234',
          }),
      })
    ).rejects.toThrow('launch failed');

    expect(closed).toStrictEqual(['fixture']);
    await expect(access(userDataDir)).rejects.toThrow('ENOENT');
  });

  it('opens the fixture and side panel pages, logs their URLs, and cleans up on shutdown', async () => {
    const userDataDir = await createProfileDir();
    const visited: string[] = [];
    const logs: string[] = [];
    const closed: string[] = [];
    const closeContext = vi.fn(async () => {
      await Promise.resolve();
      closed.push('context');
    });
    const closeFixture = vi.fn(async () => {
      await Promise.resolve();
      closed.push('fixture');
    });
    const context = {
      close: closeContext,
      newPage: () =>
        Promise.resolve({
          goto: (url: string) => {
            visited.push(url);
            return Promise.resolve();
          },
        }),
      serviceWorkers: () => [{ url: () => serviceWorkerUrl }],
      waitForEvent: () => Promise.resolve({ url: () => serviceWorkerUrl }),
    };

    await runDebugChrome({
      accessManifest: () => Promise.resolve(),
      createUserDataDir: () => Promise.resolve(userDataDir),
      extensionPath: '/extension',
      launchContext: () => Promise.resolve(context),
      log: line => {
        logs.push(line);
      },
      shutdown: Promise.resolve(),
      startFixtureServer: () =>
        Promise.resolve({
          close: closeFixture,
          url: 'http://127.0.0.1:4321',
        }),
    });

    expect(visited).toStrictEqual([
      'http://127.0.0.1:4321',
      `chrome-extension://${extensionId}/sidepanel.html`,
    ]);
    expect(logs).toStrictEqual(
      expect.arrayContaining([
        `Extension ID: ${extensionId}`,
        'Fixture page: http://127.0.0.1:4321',
        `Side panel page: chrome-extension://${extensionId}/sidepanel.html`,
      ])
    );
    expect(closed).toStrictEqual(['context', 'fixture']);
    await expect(access(userDataDir)).rejects.toThrow('ENOENT');
  });

  it('tries every resource when an earlier close fails', async () => {
    const userDataDir = await createProfileDir();
    const closed: string[] = [];
    const closeFixture = vi.fn(async () => {
      await Promise.resolve();
      closed.push('fixture');
    });
    const cleanup = createDebugCleanup({
      context: {
        close: () => Promise.reject(new Error('context close failed')),
      },
      fixture: { close: closeFixture },
      userDataDir,
    });

    await expect(cleanup()).rejects.toThrow('Failed to clean up Chrome debug resources.');
    expect(closed).toStrictEqual(['fixture']);
    await expect(access(userDataDir)).rejects.toThrow('ENOENT');
  });

  it('runs cleanup only once for repeated and concurrent calls', async () => {
    const gate = createShutdownSignal();
    let contextCloseCalls = 0;
    const closed: string[] = [];
    const closeContext = vi.fn(() => {
      contextCloseCalls += 1;
      return gate.promise;
    });
    const closeFixture = vi.fn(async () => {
      await Promise.resolve();
      closed.push('fixture');
    });
    const cleanup = createDebugCleanup({
      context: { close: closeContext },
      fixture: { close: closeFixture },
    });

    const first = cleanup();
    const second = cleanup();
    gate.request();
    await Promise.all([first, second]);
    await cleanup();

    expect([contextCloseCalls, closed]).toStrictEqual([1, ['fixture']]);
  });
});
