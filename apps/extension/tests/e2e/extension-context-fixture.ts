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

const UTS_PRODUCTION_ORIGIN = 'https://uts.kiloapps.io';
const KILO_API_PRODUCTION_ORIGIN = 'https://app.kilo.ai';
const UTS_ACCOUNT_DATABASE = 'kilo-uts-account-production';
const EXTENSION_CLIENT_ID = 'kilo-extension';

/** The scope every Agents read asks for, and the one a spec keys its per-account fixtures by. */
export const EXTENSION_READ_SCOPE = 'kilo-api:cloud-agent.sessions.read';

/** One seeded UTS account: the grant the panel stores and the profile it reads back. */
export interface ExtensionUtsIdentity {
  readonly email: string;
  readonly grantId: string;
  readonly subject: string;
}

export const DEFAULT_UTS_IDENTITY: ExtensionUtsIdentity = {
  email: 'user@kilo.ai',
  grantId: '6f9619ff-8b86-4d01-b42d-00cf4fc964ff',
  subject: 'user-1',
};

/* A refresh credential of the shape `FirstPartyRefreshTokenSchema` accepts. Nothing rotates it. */
const SEEDED_REFRESH_TOKEN = `kilo_rt_${'A'.repeat(21)}A${'A'.repeat(42)}A`;
/*
 * One expiry per test process: tokens stay identical across mints so a spec can key its fixture
 * by bearer, and the remaining lifetime stays inside the signed 32-bit timer range.
 */
const SEEDED_EXPIRY_SECONDS = Math.floor((Date.now() + 3_600_000) / 1000);

/**
 * One claim-valid UTS access token for an identity and scope. Fixed claims make the token stable
 * across mints, so a spec can key its per-account API fixture by the bearer the panel sends.
 */
export const extensionUtsAccessToken = (identity: ExtensionUtsIdentity, scope: string): string =>
  [
    Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'at+jwt' }), 'utf8').toString('base64url'),
    Buffer.from(
      JSON.stringify({
        aud: scope.slice(0, scope.indexOf(':')),
        client_id: EXTENSION_CLIENT_ID,
        env: 'production',
        exp: SEEDED_EXPIRY_SECONDS,
        iat: 1,
        iss: UTS_PRODUCTION_ORIGIN,
        jti: identity.grantId,
        scope,
        sid: identity.grantId,
        sub: identity.subject,
      }),
      'utf8'
    ).toString('base64url'),
    'fixture-signature',
  ].join('.');

interface UtsRouteState {
  identity: ExtensionUtsIdentity;
  ready: Promise<void>;
}

const utsRouteStates = new WeakMap<BrowserContext, UtsRouteState>();

const issuedTokens = (
  identity: ExtensionUtsIdentity,
  scopes: readonly string[]
): {
  access_token: string;
  audience: string;
  expires_in: number;
  scope: string;
  token_type: string;
}[] =>
  scopes.map(scope => ({
    access_token: extensionUtsAccessToken(identity, scope),
    audience: scope.slice(0, scope.indexOf(':')),
    expires_in: 3600,
    scope,
    token_type: 'Bearer',
  }));

/**
 * The token, revoke and profile endpoints a seeded grant needs. Routes are installed once per
 * context; later seeds only move the identity the handlers answer with.
 */
export const clearExtensionStorage = async (
  page: Page,
  staleKeys: { keys: readonly string[]; prefixes: readonly string[] }
): Promise<void> => {
  await page.evaluate(
    stale =>
      new Promise<void>((resolve, reject) => {
        const chromeApi = (
          globalThis as typeof globalThis & {
            chrome?: {
              runtime?: { lastError?: { message?: string } };
              storage?: {
                local?: {
                  get: (keys: null, callback: (items: Record<string, unknown>) => void) => void;
                  remove: (keys: string[], callback: () => void) => void;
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
        storage.get(null, items => {
          const keys = Object.keys(items).filter(
            key => stale.keys.includes(key) || stale.prefixes.some(prefix => key.startsWith(prefix))
          );
          if (keys.length === 0) {
            resolve();
            return;
          }
          storage.remove(keys, () => {
            const message = runtime.lastError?.message;
            if (message !== undefined && message !== '') {
              reject(new Error(message));
              return;
            }
            resolve();
          });
        });
      }),
    staleKeys
  );
};

const installUtsRoutes = (
  context: BrowserContext,
  identity: ExtensionUtsIdentity
): Promise<void> => {
  const existing = utsRouteStates.get(context);

  if (existing !== undefined) {
    existing.identity = identity;
    return existing.ready;
  }

  const state: UtsRouteState = { identity, ready: Promise.resolve() };
  utsRouteStates.set(context, state);

  const tokenRoute = context.route(`${UTS_PRODUCTION_ORIGIN}/token`, async route => {
    const fields = new URLSearchParams(route.request().postData() ?? '');
    const scopes = (fields.get('scope') ?? '').split(' ').filter(Boolean);
    const tokens = issuedTokens(state.identity, scopes);
    const [first] = tokens;

    if (first === undefined) {
      await route.fulfill({ json: { error: 'invalid_request' }, status: 400 });
      return;
    }

    await route.fulfill({
      json: {
        access_token: first.access_token,
        expires_in: first.expires_in,
        issued_tokens: tokens,
        ...(fields.get('grant_type') === 'authorization_code'
          ? { refresh_token: SEEDED_REFRESH_TOKEN, refresh_token_expires_in: 3600 }
          : {}),
        scope: first.scope,
        token_type: first.token_type,
      },
      status: 200,
    });
  });
  const revokeRoute = context.route(`${UTS_PRODUCTION_ORIGIN}/revoke`, route =>
    route.fulfill({ body: '', status: 200 })
  );
  const profileRoute = context.route(`${KILO_API_PRODUCTION_ORIGIN}/api/profile`, route =>
    route.fulfill({
      json: { user: { email: state.identity.email, id: state.identity.subject } },
      status: 200,
    })
  );
  state.ready = (async () => {
    await Promise.all([tokenRoute, revokeRoute, profileRoute]);
  })();

  return state.ready;
};

/** Seeds storage and reloads in the same page task, so the live panel cannot write its own
 * in-memory defaults over the seed before the reload. */
export const seedExtensionStorageAndReload = async (
  page: Page,
  items: Record<string, unknown>
): Promise<void> => {
  await page.evaluate(async storageItems => {
    const local = (
      globalThis as typeof globalThis & {
        chrome?: {
          storage?: {
            local?: {
              get: (keys: string[], callback: (items: Record<string, unknown>) => void) => void;
              set: (items: Record<string, unknown>) => Promise<void>;
            };
          };
        };
      }
    ).chrome?.storage?.local;
    if (local === undefined) {
      throw new Error('Extension runtime storage is unavailable.');
    }
    const scoped = new Set([
      'kiloAgentConversation',
      'kiloAgentConversations',
      'kiloAgentDrafts',
      'kiloAgentWorkflows',
      'kiloAgentWorkflowsIndex',
      'kiloAgentWorkflowsIndexRevision',
      'kiloPendingWorkflowSave',
      'kiloRemoteMcpServers',
      'kiloWorkflowSettings',
    ]);
    const needsSubject = Object.keys(storageItems).some(
      key => scoped.has(key) || key.startsWith('kiloAgentConversationItem::')
    );
    let subject = (globalThis as typeof globalThis & { __kiloE2eSubject?: string })
      .__kiloE2eSubject;
    if (needsSubject && subject === undefined) {
      const ownerRaw = await new Promise<unknown>(resolve => {
        local.get(['kiloAccountOwner'], itemsInStorage => {
          resolve(itemsInStorage['kiloAccountOwner']);
        });
      });
      let owner: unknown = ownerRaw;
      if (typeof ownerRaw === 'string') {
        try {
          owner = JSON.parse(ownerRaw);
        } catch {
          owner = undefined;
        }
      }
      if (typeof owner === 'object' && owner !== null && 'subject' in owner) {
        const ownerSubject = owner.subject;
        if (typeof ownerSubject === 'string' && ownerSubject.length > 0) {
          subject = ownerSubject;
        }
      }
    }
    const resolvedSubject = subject ?? 'user-1';
    const mirrored: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(storageItems)) {
      if (scoped.has(key)) {
        mirrored[`${key}:${resolvedSubject}`] = value;
      } else if (key.startsWith('kiloAgentConversationItem::')) {
        mirrored[
          `kiloAgentConversationItem:${encodeURIComponent(resolvedSubject)}${key.slice('kiloAgentConversationItem'.length)}`
        ] = value;
      } else {
        mirrored[key] = value;
      }
    }
    await local.set(mirrored);
    globalThis.location.reload();
  }, items);
};

export const setExtensionStorage = async (
  page: Page,
  items: Record<string, unknown>
): Promise<void> => {
  await page.evaluate(
    storageItems =>
      (async (): Promise<void> => {
        const chromeApi = (
          globalThis as typeof globalThis & {
            chrome?: {
              runtime?: { lastError?: { message?: string } };
              storage?: {
                local?: {
                  get: (keys: string[], callback: (items: Record<string, unknown>) => void) => void;
                  set: (items: Record<string, unknown>, callback: () => void) => void;
                };
              };
            };
          }
        ).chrome;

        const runtime = chromeApi?.runtime;
        const storage = chromeApi?.storage?.local;

        if (runtime === undefined || storage === undefined) {
          throw new Error('Extension runtime storage is unavailable.');
        }

        const getItems = (keys: string[]): Promise<Record<string, unknown>> =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            storage.get(keys, itemsInStorage => {
              const message = runtime.lastError?.message;

              if (message !== undefined && message !== '') {
                reject(new Error(message));
                return;
              }

              resolve(itemsInStorage);
            });
          });

        const scoped = new Set([
          'kiloAgentConversation',
          'kiloAgentConversations',
          'kiloAgentDrafts',
          'kiloAgentWorkflows',
          'kiloAgentWorkflowsIndex',
          'kiloAgentWorkflowsIndexRevision',
          'kiloPendingWorkflowSave',
          'kiloRemoteMcpServers',
          'kiloWorkflowSettings',
        ]);
        const needsSubject = Object.keys(storageItems).some(
          key => scoped.has(key) || key.startsWith('kiloAgentConversationItem::')
        );
        let subject = (globalThis as typeof globalThis & { __kiloE2eSubject?: string })
          .__kiloE2eSubject;
        if (needsSubject && subject === undefined) {
          const ownerItems = await getItems(['kiloAccountOwner']);
          const ownerRaw = ownerItems['kiloAccountOwner'];
          let owner: unknown = ownerRaw;
          if (typeof ownerRaw === 'string') {
            try {
              owner = JSON.parse(ownerRaw);
            } catch {
              owner = undefined;
            }
          }
          if (typeof owner === 'object' && owner !== null && 'subject' in owner) {
            const ownerSubject = owner.subject;
            if (typeof ownerSubject === 'string' && ownerSubject.length > 0) {
              subject = ownerSubject;
            }
          }
        }
        const resolvedSubject = subject ?? 'user-1';
        const mirrored: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(storageItems)) {
          if (scoped.has(key)) {
            mirrored[`${key}:${resolvedSubject}`] = value;
          } else if (key.startsWith('kiloAgentConversationItem::')) {
            mirrored[
              `kiloAgentConversationItem:${encodeURIComponent(resolvedSubject)}${key.slice('kiloAgentConversationItem'.length)}`
            ] = value;
          } else {
            mirrored[key] = value;
          }
        }

        await new Promise<void>((resolve, reject) => {
          storage.set(mirrored, () => {
            const message = runtime.lastError?.message;

            if (message !== undefined && message !== '') {
              reject(new Error(message));
              return;
            }

            resolve();
          });
        });
      })(),
    items
  );
};

/**
 * Seed the UTS account the panel checks on load: one active grant in the environment's
 * IndexedDB, a non-extractable device key pair the token call signs DPoP with, and the token,
 * revoke and profile endpoints that answer for it.
 */
export const seedExtensionAuth = async (
  page: Page,
  identity: ExtensionUtsIdentity = DEFAULT_UTS_IDENTITY
): Promise<void> => {
  await installUtsRoutes(page.context(), identity);
  await page.evaluate(
    async ({
      account,
      database,
      refreshToken,
    }: {
      account: { grantId: string; subject: string };
      database: string;
      refreshToken: string;
    }) => {
      const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
        'sign',
        'verify',
      ]);
      const opened = Promise.withResolvers<IDBDatabase>();
      const request = indexedDB.open(database, 1);
      request.addEventListener(
        'upgradeneeded',
        () => {
          request.result.createObjectStore('session');
        },
        { once: true }
      );
      request.addEventListener(
        'error',
        () => {
          opened.reject(request.error);
        },
        { once: true }
      );
      request.addEventListener(
        'success',
        () => {
          opened.resolve(request.result);
        },
        { once: true }
      );
      const databaseHandle = await opened.promise;
      try {
        const written = Promise.withResolvers<void>();
        const transaction = databaseHandle.transaction('session', 'readwrite');
        transaction.addEventListener(
          'complete',
          () => {
            written.resolve();
          },
          { once: true }
        );
        transaction.addEventListener(
          'error',
          () => {
            written.reject(transaction.error);
          },
          { once: true }
        );
        transaction
          .objectStore('session')
          .put({ account, keys, kind: 'active', refreshToken }, 'account');
        (globalThis as typeof globalThis & { __kiloE2eSubject?: string }).__kiloE2eSubject =
          account.subject;
        await written.promise;
      } finally {
        databaseHandle.close();
      }
    },
    {
      account: { grantId: identity.grantId, subject: identity.subject },
      database: UTS_ACCOUNT_DATABASE,
      refreshToken: SEEDED_REFRESH_TOKEN,
    }
  );
};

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
      (async (): Promise<unknown> => {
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
          throw new Error('Extension local storage is unavailable.');
        }

        const getItems = (keys: string[]): Promise<Record<string, unknown>> =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            storage.get(keys, itemsInStorage => {
              const message = runtime.lastError?.message;

              if (message !== undefined && message !== '') {
                reject(new Error(message));
                return;
              }

              resolve(itemsInStorage);
            });
          });

        const scoped = new Set([
          'kiloAgentConversation',
          'kiloAgentConversations',
          'kiloAgentDrafts',
          'kiloAgentWorkflows',
          'kiloAgentWorkflowsIndex',
          'kiloAgentWorkflowsIndexRevision',
          'kiloPendingWorkflowSave',
          'kiloRemoteMcpServers',
          'kiloWorkflowSettings',
        ]);
        let resolvedKey = storageKey;
        if (scoped.has(storageKey)) {
          let subject = (globalThis as typeof globalThis & { __kiloE2eSubject?: string })
            .__kiloE2eSubject;
          if (subject === undefined) {
            const ownerItems = await getItems(['kiloAccountOwner']);
            const ownerRaw = ownerItems['kiloAccountOwner'];
            let owner: unknown = ownerRaw;
            if (typeof ownerRaw === 'string') {
              try {
                owner = JSON.parse(ownerRaw);
              } catch {
                owner = undefined;
              }
            }
            if (typeof owner === 'object' && owner !== null && 'subject' in owner) {
              const ownerSubject = owner.subject;
              if (typeof ownerSubject === 'string' && ownerSubject.length > 0) {
                subject = ownerSubject;
              }
            }
          }
          resolvedKey = `${storageKey}:${subject ?? 'user-1'}`;
        }

        const items = await getItems([resolvedKey]);
        return items[resolvedKey];
      })(),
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
                          keys: string[] | null,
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

              storage.get(null, items => {
                const message = runtime.lastError?.message;

                if (message !== undefined && message !== '') {
                  reject(new Error(message));
                  return;
                }

                resolve(
                  JSON.stringify(
                    Object.fromEntries(
                      Object.entries(items).filter(([key]) =>
                        key.startsWith('kiloAgentConversation')
                      )
                    )
                  ).includes(expectedText)
                );
              });
            }),
          text
        ),
      { timeout: 15_000 }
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
/**
 * A real-STS local stack does not auto-approve an extension authorization. Complete the web
 * BFF's UTS sign-in first, so the issuer's browser session exists in this context before the
 * panel's authorization window opens.
 */
const devMailSchema = z.object({ link: z.string().min(1) });
const devMailErrorSchema = z.object({ error: z.literal('not_found') });
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const SYNTHETIC_MAILBOX = /@(?:[a-z0-9-]+\.)*(?:example\.(?:com|test)|kilo\.local)$/i;

function loopbackOrigin(value: string, name: string): URL {
  const origin = new URL(value);
  if (!/^https?:$/.test(origin.protocol) || !LOOPBACK_HOSTS.has(origin.hostname)) {
    throw new Error(`${name} must be loopback, not ${origin.origin}`);
  }
  return origin;
}

function localMailbox(): string {
  const address = process.env['LOCAL_USER_EMAIL'] ?? 'fl@fl.fl';
  if (address !== 'fl@fl.fl' && !SYNTHETIC_MAILBOX.test(address)) {
    throw new Error(`The local sign-in mailbox must be synthetic, not ${address}`);
  }
  return address;
}

/**
 * The issuer asks a person to continue the app's authorization in a separate window. Wait for
 * that window and press its same-origin Continue button.
 */
export const confirmLocalUtsApp = async (context: BrowserContext): Promise<void> => {
  const issuer = loopbackOrigin(process.env['UTS_ISSUER'] ?? 'http://localhost:8800', 'UTS_ISSUER');
  const isExtensionAuthorize = (candidate: string): boolean => {
    try {
      const url = new URL(candidate);
      return (
        url.origin === issuer.origin &&
        url.pathname === '/authorize' &&
        url.searchParams.get('client_id') === 'kilo-extension'
      );
    } catch {
      return false;
    }
  };
  const page = await context.waitForEvent('page', {
    predicate: candidate =>
      candidate.url() === 'about:blank' || isExtensionAuthorize(candidate.url()),
    timeout: 15_000,
  });
  await page.waitForURL(url => isExtensionAuthorize(url.href), { timeout: 15_000 });
  await page.waitForLoadState('domcontentloaded');
  const continueButton = page.locator('#confirm-app');
  await continueButton.waitFor({ state: 'visible', timeout: 15_000 });
  await continueButton.click({ timeout: 10_000 });
};

/** Opens the Settings dialog only after the signed-in panel has mounted. */
export const openSettings = async (page: Page): Promise<void> => {
  await expect(page.getByLabel('Agents beta')).toBeVisible({ timeout: 15_000 });
  await page.getByLabel('Settings').click();
};

export const establishLocalUtsSession = async (
  context: BrowserContext,
  webOrigin: string
): Promise<void> => {
  const web = loopbackOrigin(webOrigin, 'LOCAL_BACKEND_ORIGIN');
  const issuer = loopbackOrigin(process.env['UTS_ISSUER'] ?? 'http://localhost:8800', 'UTS_ISSUER');
  const address = localMailbox();
  const fixtureBearer = process.env['UTS_DEV_FIXTURE_HANDOFF'];
  if (fixtureBearer === undefined || fixtureBearer.length === 0) {
    throw new Error('UTS_DEV_FIXTURE_HANDOFF is required to read the local sign-in mail');
  }
  const mailUrl = `${issuer.origin}/__dev/mail?to=${encodeURIComponent(address)}`;
  const mailHeaders = { authorization: `Bearer ${fixtureBearer}` };
  /* Probe the authenticated outbox before sending anything; 404 is an empty mailbox. */
  const probe = await context.request.get(mailUrl, {
    headers: mailHeaders,
    maxRedirects: 0,
  });
  const probeStatus = probe.status();
  if (probeStatus >= 300 && probeStatus < 400) {
    throw new Error(`The local sign-in mail redirected to ${probe.headers()['location'] ?? ''}`);
  }
  if (probeStatus === 404) {
    let body: unknown = null;
    try {
      body = await probe.json();
    } catch {
      body = null;
    }
    if (!devMailErrorSchema.safeParse(body).success) {
      throw new Error('The local fixture bearer was refused');
    }
  } else if (!probe.ok()) {
    throw new Error(`The local sign-in mail answered ${probeStatus}`);
  }
  const page = await context.newPage();
  await page.goto(
    `${web.origin}/users/sign_in?fakeUser=${encodeURIComponent(address)}&callbackPath=%2F`
  );
  /* Complete the issuer's own email sign-in; its link sets the browser session cookie. */
  await page.goto(`${issuer.origin}/signin`);
  const emailInput = page.locator('input[type="email"]');
  await expect(emailInput.first()).toBeVisible();
  await emailInput.first().fill(address);
  await emailInput.first().press('Enter');
  const mailbox = await page.request.get(mailUrl, { headers: mailHeaders });
  if (!mailbox.ok()) {
    throw new Error(`The local sign-in mail answered ${mailbox.status()}`);
  }
  const { link } = devMailSchema.parse(await mailbox.json());
  const linkUrl = new URL(link);
  if (linkUrl.origin !== issuer.origin) {
    throw new Error(`The sign-in link left the local issuer: ${linkUrl.origin}`);
  }
  await page.goto(linkUrl.href);
  const confirmation = page.getByRole('button', { name: /sign in as/i });
  await confirmation.first().waitFor({ state: 'visible', timeout: 15_000 });
  await confirmation.first().click();
  await expect
    .poll(
      async () => {
        const cookies = await context.cookies();
        return cookies.some(
          cookie => cookie.name === '__Host-uts_session' && cookie.value.length > 0
        );
      },
      { timeout: 30_000 }
    )
    .toBe(true);
  await page.close();
};
