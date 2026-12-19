/* eslint-disable import/no-nodejs-modules, promise/avoid-new, promise/prefer-await-to-callbacks */
import { chromium } from '@playwright/test';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

const extensionPath = resolvePath(import.meta.dirname, '../.output-e2e/chrome-mv3-e2e');

interface FixtureServer {
  close: () => Promise<void>;
  url: string;
}

interface DebugServiceWorker {
  url: () => string;
}

interface DebugPage {
  goto: (url: string) => Promise<unknown>;
}

interface DebugContext {
  close: () => Promise<void>;
  newPage: () => Promise<DebugPage>;
  serviceWorkers: () => DebugServiceWorker[];
  waitForEvent: (event: 'serviceworker') => Promise<DebugServiceWorker>;
}

export interface DebugCleanupResources {
  context?: Pick<DebugContext, 'close'>;
  fixture?: Pick<FixtureServer, 'close'>;
  userDataDir?: string;
}

export interface DebugChromeOptions {
  accessManifest: () => Promise<void>;
  createUserDataDir: () => Promise<string>;
  extensionPath: string;
  launchContext: (userDataDir: string, extensionPath: string) => Promise<DebugContext>;
  log: (line: string) => void;
  shutdown: Promise<void>;
  startFixtureServer: () => Promise<FixtureServer>;
}

const startFixtureServer = async (): Promise<FixtureServer> => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`
      <!doctype html>
      <html>
        <head><title>Kilo extension debug fixture</title></head>
        <body>
          <main>
            <h1>Kilo extension debug fixture</h1>
            <p>This page exists so the extension can be tested next to a normal HTTP tab.</p>
          </main>
        </body>
      </html>
    `);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();

  if (address === null || typeof address === 'string') {
    throw new Error('Fixture server did not start on a TCP port.');
  }

  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      }),
    url: `http://127.0.0.1:${address.port}`,
  };
};

export const createShutdownSignal = (): { promise: Promise<void>; request: () => void } => {
  let requested = false;
  let resolveShutdown: () => void = () => {};
  const promise = new Promise<void>(resolve => {
    resolveShutdown = resolve;
  });

  return {
    promise,
    request: () => {
      if (requested) {
        return;
      }
      requested = true;
      resolveShutdown();
    },
  };
};

const cleanupResources = async (resources: DebugCleanupResources): Promise<void> => {
  const failures: unknown[] = [];
  if (resources.context !== undefined) {
    try {
      await resources.context.close();
    } catch (error) {
      failures.push(error);
    }
  }
  if (resources.fixture !== undefined) {
    try {
      await resources.fixture.close();
    } catch (error) {
      failures.push(error);
    }
  }
  if (resources.userDataDir !== undefined) {
    try {
      await rm(resources.userDataDir, { force: true, recursive: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'Failed to clean up Chrome debug resources.');
  }
};

export const createDebugCleanup = (resources: DebugCleanupResources): (() => Promise<void>) => {
  let pending: Promise<void> | undefined = undefined;
  return () => {
    pending ??= cleanupResources(resources);
    return pending;
  };
};

class ShutdownInterruptError extends Error {
  constructor() {
    super('Chrome debug startup interrupted by shutdown signal.');
    this.name = 'ShutdownInterruptError';
  }
}

export const runDebugChrome = async (options: DebugChromeOptions): Promise<void> => {
  const resources: DebugCleanupResources = {};
  const cleanup = createDebugCleanup(resources);
  const removeDir = (dir: string): Promise<void> => rm(dir, { force: true, recursive: true });

  const shutdownSentinel = Symbol('shutdown');
  let shutdownRequested = false;
  const shutdownWatcher = (async (): Promise<typeof shutdownSentinel> => {
    try {
      await options.shutdown;
    } catch {
      // A failed shutdown signal still interrupts startup.
    }
    shutdownRequested = true;
    return shutdownSentinel;
  })();
  // Let an already-resolved shutdown signal mark itself before any startup step runs.
  await Promise.resolve();

  const raceShutdown = async <Result>(
    operation: () => Promise<Result>,
    handleLateResolution?: (value: Result) => void | Promise<void>,
    handleLateFailure?: () => void | Promise<void>
  ): Promise<Result> => {
    if (shutdownRequested) {
      throw new ShutdownInterruptError();
    }
    const pending = operation();
    const result = await Promise.race([shutdownWatcher, pending]);
    if (result === shutdownSentinel) {
      void (async () => {
        let value: Result;
        try {
          value = await pending;
        } catch {
          try {
            await handleLateFailure?.();
          } catch {
            // Interrupted work failure cleanup is best-effort.
          }
          return;
        }
        try {
          await handleLateResolution?.(value);
        } catch {
          // Interrupted work that resolves late is best-effort to clean up.
        }
      })();
      throw new ShutdownInterruptError();
    }
    return result;
  };

  let primaryFailure: { error: unknown } | undefined = undefined;

  try {
    await raceShutdown(() => options.accessManifest());
    const userDataDir = await raceShutdown(() => options.createUserDataDir(), removeDir);
    resources.userDataDir = userDataDir;
    const fixture = await raceShutdown(
      () => options.startFixtureServer(),
      late => late.close()
    );
    resources.fixture = fixture;
    const context = await raceShutdown(
      () => options.launchContext(userDataDir, options.extensionPath),
      async late => {
        try {
          await late.close();
        } finally {
          await removeDir(userDataDir);
        }
      },
      () => removeDir(userDataDir)
    );
    resources.context = context;
    const [existingServiceWorker] = context.serviceWorkers();
    const serviceWorker =
      existingServiceWorker ?? (await raceShutdown(() => context.waitForEvent('serviceworker')));

    const extensionId = new URL(serviceWorker.url()).host;
    const sidePanelUrl = `chrome-extension://${extensionId}/sidepanel.html`;
    const fixturePage = await raceShutdown(() => context.newPage());
    await raceShutdown(() => fixturePage.goto(fixture.url));
    const sidePanelPage = await raceShutdown(() => context.newPage());
    await raceShutdown(() => sidePanelPage.goto(sidePanelUrl));

    options.log(`Extension ID: ${extensionId}`);
    options.log(`Fixture page: ${fixture.url}`);
    options.log(`Side panel page: ${sidePanelUrl}`);
    options.log("Click the extension toolbar icon to open Chrome's native side panel.");
    options.log('Press Ctrl+C to close the debug browser.');

    await options.shutdown;
  } catch (error) {
    primaryFailure = { error };
  }

  let cleanupFailure: { error: unknown } | undefined = undefined;
  try {
    await cleanup();
  } catch (error) {
    cleanupFailure = { error };
  }
  if (cleanupFailure !== undefined && primaryFailure !== undefined) {
    throw new AggregateError(
      [primaryFailure.error, cleanupFailure.error],
      'Chrome debug failed and resource cleanup also failed.',
      { cause: primaryFailure.error }
    );
  }
  const failure = cleanupFailure ?? primaryFailure;
  if (failure !== undefined) {
    throw failure.error;
  }
};

const main = async (): Promise<void> => {
  const shutdown = createShutdownSignal();
  const onSignal = (): void => {
    shutdown.request();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    await runDebugChrome({
      accessManifest: async () => {
        await access(join(extensionPath, 'manifest.json'));
      },
      createUserDataDir: () => mkdtemp(join(tmpdir(), 'kilo-extension-debug-')),
      extensionPath,
      launchContext: userDataDir =>
        chromium.launchPersistentContext(userDataDir, {
          args: [
            `--disable-extensions-except=${extensionPath}`,
            `--load-extension=${extensionPath}`,
          ],
          headless: false,
        }),
      log: line => {
        console.log(line);
      },
      shutdown: shutdown.promise,
      startFixtureServer,
    });
  } catch (error) {
    if (error instanceof ShutdownInterruptError) {
      return;
    }
    throw error;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
