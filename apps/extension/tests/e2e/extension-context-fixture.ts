/* eslint-disable import/no-nodejs-modules, max-lines, promise/avoid-new, promise/prefer-await-to-callbacks */
import { chromium, expect } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { rmSync } from 'node:fs';
import { access, cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { z } from 'zod';
import {
  applyPosthogE2eBrowserWorkarounds,
  EXTENSION_E2E_LAUNCH_ARGS,
  EXTENSION_E2E_USER_AGENT,
  installPosthogStub,
} from './posthog-fixture';
import type { NormalizedPosthogEvent } from './posthog-fixture';

export const extensionPath = resolvePath(import.meta.dirname, '../../.output-e2e/chrome-mv3-e2e');

/** A running fixture HTTP server: its base URL and a teardown that force-closes connections. */
export interface FixtureServer {
  close: () => Promise<void>;
  url: string;
}

export const startFixtureServer = async ({
  bodyHtml,
  host = '127.0.0.1',
  pathHtml,
  pathJson,
  pathText,
  title = 'Kilo extension fixture',
}: {
  bodyHtml?: string;
  host?: string;
  pathHtml?: Record<string, string>;
  pathJson?: Record<string, string>;
  pathText?: Record<string, string>;
  title?: string;
} = {}): Promise<FixtureServer> => {
  const fallbackHtml = `<!doctype html>
<html>
  <head><title>${title}</title></head>
  <body>
    <main>
      <h1>${title}</h1>
      ${bodyHtml ?? '<p>This page exists so content scripts run in a normal HTTP tab.</p>'}
    </main>
  </body>
</html>`;
  const server = createServer((request, response) => {
    const requestPath = (request.url ?? '/').split('?')[0] ?? '/';
    const json = pathJson?.[requestPath];

    if (json !== undefined) {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(json);

      return;
    }

    const text = pathText?.[requestPath];

    if (text !== undefined) {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(text);

      return;
    }

    const html = pathHtml?.[requestPath] ?? fallbackHtml;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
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
        // Force-close idle and active connections so server.close does NOT
        // Wait for the browser keep-alive connection to drain. Without this
        // The teardown hangs for ~55 s until the test times out.
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        server.close(error => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      }),
    url: `http://${host}:${address.port}`,
  };
};

const manifestSchema = z.looseObject({
  optional_permissions: z.array(z.string()).optional(),
  permissions: z.array(z.string()).optional(),
});

/**
 * A copy of the built extension with these optional permissions promoted to
 * required ones. Chrome grants a required permission at load time; an optional
 * one needs a prompt only a human can answer, so a headless spec that needs the
 * permission in its granted state loads this copy. The shipped manifest is not
 * touched, and the extension code under test is byte-identical.
 */
const buildGrantedExtensionCopy = async (granted: readonly string[]): Promise<string> => {
  const target = await mkdtemp(join(tmpdir(), 'kilo-extension-granted-'));
  await cp(extensionPath, target, { recursive: true });
  const manifestPath = join(target, 'manifest.json');
  // Kept as written: the build's manifest carries every field Chrome needs to load it.
  const { optional_permissions: optionalPermissions, permissions } = manifestSchema.parse(
    JSON.parse(await readFile(manifestPath, 'utf8'))
  );
  const optional = (optionalPermissions ?? []).filter(name => !granted.includes(name));

  await writeFile(
    manifestPath,
    JSON.stringify(
      {
        ...manifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8'))),
        optional_permissions: optional,
        permissions: [...new Set([...(permissions ?? []), ...granted])],
      },
      null,
      2
    )
  );

  return target;
};

/**
 * One copy per permission set for the whole worker: a launch reuses it instead
 * of copying the build again, and the copies are removed when the worker exits,
 * so a run leaves none of them behind.
 */
const grantedExtensionCopies = new Map<string, Promise<string>>();
const extensionCopiesOnDisk = new Set<string>();

process.once('exit', () => {
  for (const copy of extensionCopiesOnDisk) {
    try {
      rmSync(copy, { force: true, recursive: true });
    } catch {
      // A temporary directory the system already reclaimed needs no cleanup.
    }
  }
});

export const copyExtensionWithGrantedPermissions = async (
  granted: readonly string[]
): Promise<string> => {
  const key = [...granted].toSorted().join(',');
  const existing = grantedExtensionCopies.get(key);

  if (existing !== undefined) {
    return existing;
  }

  const copy = (async (): Promise<string> => {
    try {
      return await buildGrantedExtensionCopy(granted);
    } catch (error) {
      // A copy that failed is not cached: the next launch retries instead of replaying this error for the worker's life.
      grantedExtensionCopies.delete(key);

      throw error;
    }
  })();

  grantedExtensionCopies.set(key, copy);
  extensionCopiesOnDisk.add(await copy);

  return copy;
};

export const launchExtensionContext = async (
  /**
   * A spec that asserts on files the browser accepted passes its own directory,
   * so "no file landed" is a real directory read rather than a Playwright event.
   */
  options: {
    readonly downloadsPath?: string;
    /**
     * Browser switches a spec needs for the state it measures, appended to the
     * fixture's own — the device pixel ratio a high-DPI run renders at, above all.
     */
    readonly extraLaunchArgs?: readonly string[];
    /** Optional permissions Chrome cannot be asked for by automation, granted at load time in a copy of the build; `[]` loads the shipped manifest. */
    readonly grantPermissions?: readonly string[];
    /**
     * Playwright's own default arguments to drop as well as `--enable-automation`.
     * Playwright disables three throttling switches so test runs stay fast; a
     * spec that measures what a real user's Chrome does drops them here, and a
     * background tab is throttled the way it is in the wild.
     */
    readonly ignoreDefaultArgs?: readonly string[];
    /**
     * Playwright emulates a 1280x720 viewport at device scale factor 1 on every
     * page it opens, which overrides the scale a browser switch asks for. `true`
     * launches with no viewport override, so the window's own size and scale
     * apply — the state a real user's Chrome has.
     */
    readonly realViewport?: boolean;
  } = {}
): Promise<{
  context: BrowserContext;
  extensionId: string;
  /** `/flags` and `/decide/` URLs that hit the stub (must stay empty with flags disabled). */
  posthogFlagsOrDecideHits: string[];
  /** Capture-class PostHog events (normalized). Additive; existing callers ignore it. */
  posthogRequests: NormalizedPosthogEvent[];
  userDataDir: string;
}> => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'kilo-extension-e2e-'));
  // The normal state is the optional permissions granted: the switch asks for them, and an agent page load without the guard is refused.
  const loadedExtensionPath = await copyExtensionWithGrantedPermissions(
    options.grantPermissions ?? ['downloads']
  );
  await access(join(loadedExtensionPath, 'manifest.json'));
  const isHeaded = process.env['EXTENSION_E2E_HEADED'] === '1';

  const executablePath = process.env['EXTENSION_E2E_EXECUTABLE_PATH'];
  const channel = process.env['EXTENSION_E2E_CHANNEL'] === 'chrome' ? 'chrome' : 'chromium';

  const context = await chromium.launchPersistentContext(userDataDir, {
    args: [
      `--disable-extensions-except=${loadedExtensionPath}`,
      `--load-extension=${loadedExtensionPath}`,
      ...EXTENSION_E2E_LAUNCH_ARGS,
      ...(options.extraLaunchArgs ?? []),
    ],
    ...(options.downloadsPath === undefined ? {} : { downloadsPath: options.downloadsPath }),
    ...(executablePath === undefined ? { channel } : { executablePath }),
    headless: !isHeaded,
    ignoreDefaultArgs: ['--enable-automation', ...(options.ignoreDefaultArgs ?? [])],
    ...(options.realViewport === true ? { viewport: null } : {}),
    userAgent: EXTENSION_E2E_USER_AGENT,
  });

  await applyPosthogE2eBrowserWorkarounds(context);
  const posthogRecorder = await installPosthogStub(context);

  const [existingServiceWorker] = context.serviceWorkers();
  const serviceWorker = existingServiceWorker ?? (await context.waitForEvent('serviceworker'));
  const extensionId = new URL(serviceWorker.url()).host;

  return {
    context,
    extensionId,
    posthogFlagsOrDecideHits: posthogRecorder.flagsOrDecideHits,
    posthogRequests: posthogRecorder.events,
    userDataDir,
  };
};

export const setExtensionStorage = async (
  page: Page,
  items: Record<string, unknown>
): Promise<void> => {
  await page.evaluate(
    storageItems =>
      new Promise<void>((resolve, reject) => {
        const chromeApi = (
          globalThis as typeof globalThis & {
            chrome?: {
              runtime?: { lastError?: { message?: string } };
              storage?: {
                local?: {
                  set: (items: Record<string, unknown>, callback: () => void) => void;
                };
              };
            };
          }
        ).chrome;

        const runtime = chromeApi?.runtime;
        const storage = chromeApi?.storage?.local;

        if (runtime === undefined || storage === undefined) {
          reject(new Error('Extension runtime storage is unavailable.'));
          return;
        }

        storage.set(storageItems, () => {
          const message = runtime.lastError?.message;

          if (message !== undefined && message !== '') {
            reject(new Error(message));
            return;
          }

          resolve();
        });
      }),
    items
  );
};

export const seedExtensionAuth = (page: Page): Promise<void> =>
  setExtensionStorage(page, { kiloAuth: { token: 'token-1', userEmail: 'user@kilo.ai' } });

export const setExtensionSyncStorage = async (
  page: Page,
  items: Record<string, unknown>
): Promise<void> => {
  await page.evaluate(
    storageItems =>
      new Promise<void>((resolve, reject) => {
        const chromeApi = (
          globalThis as typeof globalThis & {
            chrome?: {
              runtime?: { lastError?: { message?: string } };
              storage?: {
                sync?: {
                  set: (items: Record<string, unknown>, callback: () => void) => void;
                };
              };
            };
          }
        ).chrome;

        const runtime = chromeApi?.runtime;
        const storage = chromeApi?.storage?.sync;

        if (runtime === undefined || storage === undefined) {
          reject(new Error('Extension sync storage is unavailable.'));
          return;
        }

        storage.set(storageItems, () => {
          const message = runtime.lastError?.message;

          if (message !== undefined && message !== '') {
            reject(new Error(message));
            return;
          }

          resolve();
        });
      }),
    items
  );
};

export const readExtensionSyncStorage = (page: Page, key: string): Promise<unknown> =>
  page.evaluate(
    storageKey =>
      new Promise<unknown>((resolve, reject) => {
        const chromeApi = (
          globalThis as typeof globalThis & {
            chrome?: {
              runtime?: { lastError?: { message?: string } };
              storage?: {
                sync?: {
                  get: (keys: string[], callback: (items: Record<string, unknown>) => void) => void;
                };
              };
            };
          }
        ).chrome;

        const runtime = chromeApi?.runtime;
        const storage = chromeApi?.storage?.sync;

        if (runtime === undefined || storage === undefined) {
          reject(new Error('Extension sync storage is unavailable.'));
          return;
        }

        storage.get([storageKey], items => {
          const message = runtime.lastError?.message;

          if (message !== undefined && message !== '') {
            reject(new Error(message));
            return;
          }

          resolve(items[storageKey]);
        });
      }),
    key
  );

export const readExtensionLocalStorage = (page: Page, key: string): Promise<unknown> =>
  page.evaluate(
    storageKey =>
      new Promise<unknown>((resolve, reject) => {
        const chromeApi = (
          globalThis as typeof globalThis & {
            chrome?: {
              runtime?: { lastError?: { message?: string } };
              storage?: {
                local?: {
                  get: (keys: string[], callback: (items: Record<string, unknown>) => void) => void;
                };
              };
            };
          }
        ).chrome;

        const runtime = chromeApi?.runtime;
        const storage = chromeApi?.storage?.local;

        if (runtime === undefined || storage === undefined) {
          reject(new Error('Extension local storage is unavailable.'));
          return;
        }

        storage.get([storageKey], items => {
          const message = runtime.lastError?.message;

          if (message !== undefined && message !== '') {
            reject(new Error(message));
            return;
          }

          resolve(items[storageKey]);
        });
      }),
    key
  );

export const waitForStoredConversationText = async (page: Page, text: string): Promise<void> => {
  await expect
    .poll(
      () =>
        page.evaluate(
          expectedText =>
            new Promise<boolean>((resolve, reject) => {
              const chromeApi = (
                globalThis as typeof globalThis & {
                  chrome?: {
                    runtime?: { lastError?: { message?: string } };
                    storage?: {
                      local?: {
                        get: (
                          keys: string[],
                          callback: (items: Record<string, unknown>) => void
                        ) => void;
                      };
                    };
                  };
                }
              ).chrome;

              const runtime = chromeApi?.runtime;
              const storage = chromeApi?.storage?.local;

              if (runtime === undefined || storage === undefined) {
                reject(new Error('Extension runtime storage is unavailable.'));
                return;
              }

              storage.get(['kiloAgentConversation', 'kiloAgentConversations'], items => {
                const message = runtime.lastError?.message;

                if (message !== undefined && message !== '') {
                  reject(new Error(message));
                  return;
                }

                resolve(
                  JSON.stringify({
                    conversations: items['kiloAgentConversations'] ?? null,
                    legacyConversation: items['kiloAgentConversation'] ?? null,
                  }).includes(expectedText)
                );
              });
            }),
          text
        ),
      { timeout: 5000 }
    )
    .toBe(true);
};

export const holdConversationScrolledUp = (
  page: Page,
  frames: number
): Promise<{ everRecapturedToBottom: boolean }> =>
  page.evaluate(
    frameCount =>
      new Promise<{ everRecapturedToBottom: boolean }>(resolve => {
        const pane = document.querySelector('[aria-label="Agent conversation"]');

        if (!(pane instanceof HTMLElement)) {
          throw new Error('Agent conversation pane was not found.');
        }

        let remainingFrames = frameCount;
        let hasForcedTop = false;
        let everRecapturedToBottom = false;
        const dragToTop = (): void => {
          // Before re-forcing the top, look at where the previous frame left us. If anything scrolled us back to the bottom after we had already dragged up, the reply stole focus during the window this helper is holding open.
          if (hasForcedTop && pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 16) {
            everRecapturedToBottom = true;
          }

          pane.scrollTop = 0;
          hasForcedTop = true;
          remainingFrames -= 1;

          if (remainingFrames > 0) {
            requestAnimationFrame(dragToTop);
            return;
          }

          resolve({ everRecapturedToBottom });
        };

        requestAnimationFrame(dragToTop);
      }),
    frames
  );
