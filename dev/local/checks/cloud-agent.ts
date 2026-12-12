/**
 * Local Cloud Agent acceptance check.
 *
 * Proves the documented local stack can complete a Cloud Agent turn and serve
 * its transcript in a browser, and that the browser relay delivers a change
 * from one browser to another. Run it from the repository root after
 * `pnpm dev:start cloud-agent`:
 *
 *   pnpm dev:check:cloud-agent
 *
 * Screenshots and the session identity go to the directory named by
 * `CLOUD_AGENT_CHECK_EVIDENCE_DIR` (default: `.e2e-evidence/cloud-agent-check`).
 * The check deletes the session it created; set `CLOUD_AGENT_CHECK_KEEP=1` to
 * keep it for inspection.
 */

import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createDrizzleClient, kilocode_users, sql } from '@kilocode/db';
import { eq } from 'drizzle-orm';
import {
  ensureTestUser,
  loadDevVars,
  loadRepoEnvFiles,
} from '../../../services/cloud-agent-next/test/e2e/auth.js';
import {
  DEFAULT_CONFIG,
  collectUntilTerminal,
  fakeDirective,
  hasPreparationForMessage,
  isMessageCompleted,
  openConnectedStream,
  sendMessage,
  startSession,
  type DriverConfig,
} from '../../../services/cloud-agent-next/test/e2e/client.js';
import { cleanupRemoteSession } from '../../../services/cloud-agent-next/test/e2e/scenarios-shared.js';
import { assertLocalStackDatabase } from './local-database.js';
import { waitForHttp } from './readiness.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const serviceDir = path.join(repoRoot, 'services/cloud-agent-next');
const webDir = path.join(repoRoot, 'apps/web');
const evidenceDir = path.resolve(
  repoRoot,
  process.env.CLOUD_AGENT_CHECK_EVIDENCE_DIR ?? '.e2e-evidence/cloud-agent-check'
);
const TURN_BUDGET_MS = 240_000;
// A reserved example domain keeps the check account obviously synthetic.
const CHECK_EMAIL = 'cloud-agent-local-check@example.com';

type ManifestService = { name: string; port: number };
type Manifest = { session?: string; services: ManifestService[] };

const START_COMMAND = '`KILO_PORT_OFFSET=auto pnpm dev:start --no-attach cloud-agent`';

function readManifest(): Manifest {
  const manifestPath = path.join(repoRoot, 'dev/logs/manifest.json');
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
  } catch {
    throw new Error(
      `No local stack manifest at ${manifestPath}. Start the stack with ${START_COMMAND}.`
    );
  }
}

/**
 * `dev:start` keeps its services in a tmux session, so a missing session means
 * the stack is stopped rather than still starting. Without tmux, the caller
 * falls back to the bounded readiness wait.
 */
function stackSessionState(session: string | undefined): 'running' | 'stopped' | 'unknown' {
  if (!session) return 'unknown';
  try {
    execFileSync('tmux', ['has-session', '-t', session], { stdio: 'ignore' });
    return 'running';
  } catch (error) {
    return (error as { code?: string }).code === 'ENOENT' ? 'unknown' : 'stopped';
  }
}

function portOf(manifest: Manifest, name: string): number {
  const service = manifest.services.find(entry => entry.name === name);
  if (service === undefined || service.port <= 0) {
    throw new Error(
      `The local stack does not report a port for ${name}. Start it with ` +
        '`KILO_PORT_OFFSET=auto pnpm dev:start --no-attach cloud-agent`.'
    );
  }
  return service.port;
}

async function requireReady(url: string, label: string, requireOk = true): Promise<void> {
  await waitForHttp(url, label, {
    requireOk,
    onWait: message => console.log(message),
  });
}

type CheckLocator = { first(): { waitFor(options: { timeout: number }): Promise<unknown> } };
type CheckPage = {
  goto(url: string, options: { waitUntil: 'domcontentloaded' }): Promise<unknown>;
  waitForURL(predicate: (url: URL) => boolean, options: { timeout: number }): Promise<unknown>;
  getByText(
    text: string,
    options: { exact: boolean }
  ): {
    first(): { waitFor(options: { timeout: number }): Promise<unknown> };
  };
  locator(selector: string): CheckLocator & { innerText(): Promise<string> };
  screenshot(options: { path: string; fullPage: boolean }): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
  evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T>;
};
type CheckContext = {
  addInitScript(script: string): Promise<unknown>;
  newPage(): Promise<CheckPage>;
};
type CheckBrowser = {
  newContext(options: { viewport: { width: number; height: number } }): Promise<CheckContext>;
  close(): Promise<unknown>;
};
type PlaywrightModule = {
  chromium: { launch(options: { headless: boolean }): Promise<CheckBrowser> };
};

const PLAYWRIGHT_INSTALL = 'pnpm --filter web exec playwright install chromium';

function requirePlaywright(): PlaywrightModule {
  try {
    const webRequire = createRequire(path.join(webDir, 'package.json'));
    return webRequire('@playwright/test') as PlaywrightModule;
  } catch {
    throw new Error(`Playwright is not installed. Run \`${PLAYWRIGHT_INSTALL}\`.`);
  }
}

/**
 * `pnpm install` adds the Playwright package but not its browser. A real
 * headless launch is the only check that covers the headless-shell binary the
 * later launch uses, so probe before a session exists and close the probe.
 */
async function requireChromium(playwright: PlaywrightModule): Promise<void> {
  let browser: CheckBrowser | undefined;
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Playwright Chromium cannot start: ${detail}. Run \`${PLAYWRIGHT_INSTALL}\` and rerun the check.`
    );
  } finally {
    await browser?.close();
  }
}

async function markUserVerified(userId: string): Promise<void> {
  await withDb(async db => {
    await db
      .update(kilocode_users)
      .set({ has_validation_stytch: true, completed_welcome_form: true })
      .where(eq(kilocode_users.id, userId));
  });
}

async function listCheckSessions(
  userId: string
): Promise<Array<{ sessionId: string; cloudAgentSessionId: string }>> {
  return withDb(async db => {
    const rows = await db.execute(sql`
      select session_id, cloud_agent_session_id
      from cli_sessions_v2
      where kilo_user_id = ${userId}
        and cloud_agent_session_id is not null
      order by updated_at desc
    `);
    return (rows.rows as Array<{ session_id: string; cloud_agent_session_id: string }>).map(
      row => ({
        sessionId: row.session_id,
        cloudAgentSessionId: row.cloud_agent_session_id,
      })
    );
  });
}

async function findKiloSessionId(userId: string, cloudAgentSessionId: string): Promise<string> {
  return withDb(async db => {
    const rows = await db.execute(sql`
      select session_id
      from cli_sessions_v2
      where kilo_user_id = ${userId}
        and cloud_agent_session_id = ${cloudAgentSessionId}
      order by updated_at desc
      limit 1
    `);
    const row = rows.rows[0] as { session_id?: string } | undefined;
    if (row?.session_id === undefined) {
      throw new Error(`No cli_sessions_v2 row for ${cloudAgentSessionId}.`);
    }
    return row.session_id;
  });
}

type RelaySnapshot = { urls: string[]; frames: string[] };

type CliSocket = {
  send(data: string): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: 'open' | 'error',
    listener: () => void,
    options?: { once?: boolean }
  ): void;
};

type CliSocketConstructor = new (url: string) => CliSocket;

// Resolved and validated against this worktree's stack once in `main`; every
// setup and cleanup query uses this value, never the raw environment again.
let databaseUrl: string | undefined;

async function withDb<T>(fn: (db: ReturnType<typeof createDrizzleClient>['db']) => Promise<T>) {
  if (databaseUrl === undefined) {
    throw new Error('No local database URL is resolved. The check refuses to touch any database.');
  }
  const client = createDrizzleClient({
    connectionString: databaseUrl,
    poolConfig: { application_name: 'cloud-agent-local-check', max: 1 },
  });
  try {
    return await fn(client.db);
  } finally {
    await client.pool.end().catch(() => {});
  }
}

/**
 * Delete a session remotely, then delete its local row only when the remote
 * delete succeeded. A retained row lets the next run retry the delete.
 */
async function deleteCheckSession(
  config: DriverConfig,
  userId: string,
  cloudAgentSessionId: string,
  kiloSessionId: string
): Promise<void> {
  const deleted = await cleanupRemoteSession(
    config,
    cloudAgentSessionId,
    'cloud-agent-check',
    kiloSessionId
  );
  if (!deleted) {
    throw new Error(
      `The remote session ${cloudAgentSessionId} was not deleted. Its local row is kept so the ` +
        "next run retries the delete. If it persists, delete the session in this stack's Web app."
    );
  }
  await deleteSessionRow(userId, kiloSessionId);
}

async function deleteSessionRow(userId: string, sessionId: string) {
  await withDb(async db => {
    await db.execute(
      sql`delete from cli_sessions_v2 where session_id = ${sessionId} and kilo_user_id = ${userId}`
    );
  });
}

async function setSessionTitle(userId: string, sessionId: string, title: string) {
  await withDb(async db => {
    await db.execute(
      sql`update cli_sessions_v2 set title = ${title}, updated_at = now()
          where session_id = ${sessionId} and kilo_user_id = ${userId}`
    );
  });
}

async function openCliSocket(url: string): Promise<CliSocket> {
  const Socket = (globalThis as unknown as { WebSocket: CliSocketConstructor }).WebSocket;
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const socket = new Socket(url);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener('open', () => resolve(), { once: true });
        socket.addEventListener('error', () => reject(new Error('CLI socket failed to open')), {
          once: true,
        });
      });
      return socket;
    } catch (error) {
      socket.close();
      lastError = error instanceof Error ? error : new Error(String(error));
      // The local STS bundle warms lazily, so the first upgrade can race its first secret read.
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
  }
  throw lastError ?? new Error('CLI socket failed to open');
}

/**
 * A legacy Kilo user token for the local CLI socket. The browser relay uses the
 * same legacy credential path locally, so the check needs no UTS fixture.
 */
function mintCliToken(
  user: { id: string; api_token_pepper?: string | null },
  secret: string
): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const payload = encode({
    env: 'development',
    kiloUserId: user.id,
    apiTokenPepper: user.api_token_pepper ?? null,
    version: 3,
    iat: now,
    exp: now + 600,
  });
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

function sendHeartbeat(socket: CliSocket, sessionId: string, title: string) {
  socket.send(
    JSON.stringify({
      type: 'heartbeat',
      protocolVersion: '1',
      sessions: [{ id: sessionId, status: 'idle', title }],
    })
  );
}

async function relaySnapshot(page: CheckPage): Promise<RelaySnapshot> {
  return page.evaluate(
    () =>
      (globalThis as unknown as { __cloudAgentCheckRelay?: RelaySnapshot })
        .__cloudAgentCheckRelay ?? { urls: [], frames: [] }
  );
}

/** Records every WebSocket the page opens and every frame it receives. */
const INSTALL_RELAY_RECORDER = `(() => {
  const original = window.WebSocket;
  const state = { urls: [], frames: [] };
  window.__cloudAgentCheckRelay = state;
  window.WebSocket = class extends original {
    constructor(url, protocols) {
      super(url, protocols);
      state.urls.push(String(url));
      this.addEventListener('message', event => {
        state.frames.push(String(event.data));
      });
    }
  };
})();`;

async function waitFor(predicate: () => Promise<boolean>, label: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}.`);
}

/**
 * The transcript renders each message under `data-message-role`. Matching the
 * reply token there proves the assistant message rendered, not only the prompt
 * or the session title, which also contain the token.
 */
function assistantMessage(page: CheckPage, text: string): CheckLocator {
  return page.locator(`[data-message-role="assistant"]:has-text(${JSON.stringify(text)})`);
}

/**
 * The boundary reports one stable event and code for any failure, so a run can
 * be counted by stage. The human message keeps the detail.
 */
type CheckStage =
  | 'startup'
  | 'database'
  | 'readiness'
  | 'chromium'
  | 'fixture'
  | 'previous_cleanup'
  | 'session_start'
  | 'cold_turn'
  | 'warm_turn'
  | 'session_row'
  | 'transcript'
  | 'relay_socket'
  | 'relay_roster'
  | 'relay_heartbeat'
  | 'relay_rename'
  | 'relay_assertion'
  | 'cleanup'
  | 'unexpected';

let checkStage: CheckStage = 'startup';

async function main(): Promise<void> {
  loadRepoEnvFiles(serviceDir);
  const manifest = readManifest();
  const workerUrl = `http://localhost:${portOf(manifest, 'cloud-agent-next')}`;
  const fakeLlmUrl = `http://localhost:${portOf(manifest, 'fake-llm')}`;
  const webUrl = `http://localhost:${portOf(manifest, 'nextjs')}`;
  const sessionIngestPort = portOf(manifest, 'cloudflare-session-ingest');
  // The check creates and funds a user and deletes rows. Refuse any database
  // that is not this worktree's stack before the first write.
  checkStage = 'database';
  databaseUrl = assertLocalStackDatabase(
    process.env.POSTGRES_URL ?? process.env.DATABASE_URL,
    portOf(manifest, 'postgres')
  );

  console.log(`worker ${workerUrl}`);
  console.log(`fake llm ${fakeLlmUrl}`);
  console.log(`web ${webUrl}`);
  console.log(`session ingest :${sessionIngestPort}`);

  checkStage = 'readiness';
  if (stackSessionState(manifest.session) === 'stopped') {
    throw new Error(
      `The local stack session "${manifest.session}" is not running. Start it with ${START_COMMAND}.`
    );
  }
  await requireReady(`${workerUrl}/health`, 'cloud-agent-next');
  // The signed-out root answers 307 to the sign-in page; any answer means Next serves.
  await requireReady(`${webUrl}/`, 'the web app', false);
  await requireReady(fakeLlmUrl, 'fake-llm', false);

  checkStage = 'chromium';
  const playwright = requirePlaywright();
  await requireChromium(playwright);

  checkStage = 'fixture';
  const devVars = loadDevVars(serviceDir);
  const user = await ensureTestUser(databaseUrl, CHECK_EMAIL, { funded: true });
  await markUserVerified(user.id);
  console.log(`check user ${user.email}`);

  const config: DriverConfig = {
    ...DEFAULT_CONFIG,
    user,
    workerUrl,
    fakeLlmUrl,
    expectControlPlane: true,
    nextAuthSecret: devVars.NEXTAUTH_SECRET ?? '',
    internalApiSecret: devVars.INTERNAL_API_SECRET,
  };

  checkStage = 'previous_cleanup';
  for (const previous of await listCheckSessions(user.id)) {
    console.log(`cleaning previous check session ${previous.cloudAgentSessionId}`);
    await deleteCheckSession(config, user.id, previous.cloudAgentSessionId, previous.sessionId);
  }

  const coldToken = `cold-${Date.now().toString(36)}`;
  const warmToken = `warm-${Date.now().toString(36)}`;
  checkStage = 'session_start';
  const session = await startSession(config, { prompt: fakeDirective(`echo:${coldToken}`) });
  console.log(`cold session ${session.cloudAgentSessionId} / ${session.kiloSessionId}`);

  let kiloSessionId = session.kiloSessionId;
  let primaryError: unknown;
  let cleanupError: unknown;
  try {
    checkStage = 'cold_turn';
    let coldStream: Awaited<ReturnType<typeof openConnectedStream>> | undefined;
    try {
      coldStream = await openConnectedStream(config, session.cloudAgentSessionId);
      const cold = await collectUntilTerminal(coldStream, session.messageId, TURN_BUDGET_MS);
      // Read the type before the predicate narrows the terminal to `null`.
      const coldEventType = cold.terminal?.streamEventType ?? 'no terminal event';
      if (!isMessageCompleted(cold.terminal, session.messageId)) {
        throw new Error(`Cold turn did not complete: ${coldEventType}.`);
      }
      console.log('cold turn completed');
    } finally {
      coldStream?.close();
    }

    checkStage = 'warm_turn';
    const warm = await sendMessage(config, {
      cloudAgentSessionId: session.cloudAgentSessionId,
      prompt: fakeDirective(`echo:${warmToken}`),
    });
    let warmStream: Awaited<ReturnType<typeof openConnectedStream>> | undefined;
    try {
      warmStream = await openConnectedStream(config, session.cloudAgentSessionId);
      const hot = await collectUntilTerminal(warmStream, warm.messageId, TURN_BUDGET_MS);
      const warmEventType = hot.terminal?.streamEventType ?? 'no terminal event';
      if (!isMessageCompleted(hot.terminal, warm.messageId)) {
        throw new Error(`Warm turn did not complete: ${warmEventType}.`);
      }
      if (hasPreparationForMessage(hot.events, warm.messageId)) {
        throw new Error('Warm turn prepared a new workspace instead of reusing the cold one.');
      }
      console.log('warm turn completed on the same workspace');
    } finally {
      warmStream?.close();
    }

    checkStage = 'session_row';
    kiloSessionId = await findKiloSessionId(user.id, session.cloudAgentSessionId);
    checkStage = 'transcript';
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(
      path.join(evidenceDir, 'session.json'),
      `${JSON.stringify(
        { userId: user.id, cloudAgentSessionId: session.cloudAgentSessionId, kiloSessionId },
        null,
        2
      )}\n`
    );

    // Rename the session the transcript shows, so both browsers render the same directory entry.
    const relaySessionId = kiloSessionId;
    const titleBefore = `Relay before ${coldToken}`;
    const titleAfter = `Relay after ${coldToken}`;
    await setSessionTitle(user.id, relaySessionId, titleBefore);

    const browser = await playwright.chromium.launch({ headless: true });
    try {
      const contextA = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      await contextA.addInitScript(INSTALL_RELAY_RECORDER);
      const pageA = await contextA.newPage();
      const signIn = (callbackPath: string) =>
        `${webUrl}/users/sign_in?fakeUser=${encodeURIComponent(user.email)}&callbackPath=${encodeURIComponent(callbackPath)}`;
      await pageA.goto(signIn(`/cloud/sessions/${kiloSessionId}`), {
        waitUntil: 'domcontentloaded',
      });
      await pageA.waitForURL(url => url.pathname.startsWith('/cloud'), { timeout: 60_000 });
      await assistantMessage(pageA, coldToken).first().waitFor({ timeout: 60_000 });
      await assistantMessage(pageA, warmToken).first().waitFor({ timeout: 60_000 });
      await pageA.screenshot({ path: path.join(evidenceDir, 'transcript.png'), fullPage: false });
      console.log('transcript renders the cold and warm turns');

      const contextB = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      await contextB.addInitScript(INSTALL_RELAY_RECORDER);
      const pageB = await contextB.newPage();
      await pageB.goto(signIn(`/cloud/sessions/${kiloSessionId}`), {
        waitUntil: 'domcontentloaded',
      });
      await pageB.waitForURL(url => url.pathname.startsWith('/cloud'), { timeout: 60_000 });

      const relayUrl = `:${sessionIngestPort}/api/user/web`;
      checkStage = 'relay_socket';
      await waitFor(
        async () => (await relaySnapshot(pageA)).urls.some(url => url.includes(relayUrl)),
        'the first browser relay socket',
        30_000
      );
      await waitFor(
        async () => (await relaySnapshot(pageB)).urls.some(url => url.includes(relayUrl)),
        'the second browser relay socket',
        30_000
      );
      checkStage = 'relay_roster';
      await waitFor(
        async () =>
          (await relaySnapshot(pageA)).frames.some(frame => frame.includes('sessions.list')),
        'the first browser relay roster',
        30_000
      );
      await waitFor(
        async () =>
          (await relaySnapshot(pageB)).frames.some(frame => frame.includes('sessions.list')),
        'the second browser relay roster',
        30_000
      );
      console.log('both browsers hold an open relay socket and receive the roster');

      const pageBTimeOrigin = await pageB.evaluate(() => performance.timeOrigin);
      const cliToken = mintCliToken(user, devVars.NEXTAUTH_SECRET ?? '');
      const cliSocket = await openCliSocket(
        `ws://localhost:${sessionIngestPort}/api/user/cli?token=${encodeURIComponent(cliToken)}`
      );
      try {
        const renamed = new Promise<string>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('The relay did not deliver the rename to the CLI socket.')),
            30_000
          );
          cliSocket.addEventListener('message', event => {
            const parsed = JSON.parse(String(event.data)) as {
              type?: string;
              event?: string;
              data?: { sessionId?: string; title?: string };
            };
            if (
              parsed.type === 'system' &&
              parsed.event === 'session.renamed' &&
              parsed.data?.sessionId === relaySessionId
            ) {
              clearTimeout(timer);
              resolve(parsed.data.title ?? '');
            }
          });
        });
        // A failure before the await must not surface this timeout as an unhandled rejection.
        void renamed.catch(() => {});

        checkStage = 'relay_heartbeat';
        sendHeartbeat(cliSocket, relaySessionId, titleBefore);
        const hasTitle = (snapshot: RelaySnapshot, title: string) =>
          snapshot.frames.some(frame => frame.includes(title));
        await waitFor(
          async () => hasTitle(await relaySnapshot(pageA), titleBefore),
          'the first browser relay heartbeat',
          30_000
        );
        await waitFor(
          async () => hasTitle(await relaySnapshot(pageB), titleBefore),
          'the second browser relay heartbeat',
          30_000
        );

        checkStage = 'relay_rename';
        const rename = await pageA.evaluate(
          async ({ sessionId, title }) => {
            const response = await fetch('/api/trpc/cliSessionsV2.rename', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ session_id: sessionId, title }),
            });
            return {
              status: response.status,
              isError: (await response.text()).includes('"error"'),
            };
          },
          { sessionId: relaySessionId, title: titleAfter }
        );
        if (rename.status !== 200 || rename.isError) {
          throw new Error(`Renaming from the browser failed with HTTP ${rename.status}.`);
        }
        const relayedTitle = await renamed;
        if (relayedTitle !== titleAfter) {
          throw new Error(
            `The relay delivered ${JSON.stringify(relayedTitle)} instead of the title.`
          );
        }
        sendHeartbeat(cliSocket, relaySessionId, titleAfter);
        await waitFor(
          async () => hasTitle(await relaySnapshot(pageA), titleAfter),
          'the renamed title in the first browser',
          30_000
        );
        await waitFor(
          async () => hasTitle(await relaySnapshot(pageB), titleAfter),
          'the renamed title in the second browser',
          30_000
        );
        checkStage = 'relay_assertion';
        await pageB.getByText(titleAfter, { exact: false }).first().waitFor({ timeout: 30_000 });
        const pageBStillLoaded = await pageB.evaluate(
          origin => performance.timeOrigin === origin,
          pageBTimeOrigin
        );
        if (!pageBStillLoaded) {
          throw new Error('The second browser reloaded instead of receiving the relay update.');
        }
        console.log('a rename in the first browser reached the second browser through the relay');
      } finally {
        cliSocket.close();
      }
      await pageA.screenshot({
        path: path.join(evidenceDir, 'relay-browser-a.png'),
        fullPage: false,
      });
      await pageB.screenshot({
        path: path.join(evidenceDir, 'relay-browser-b.png'),
        fullPage: false,
      });
    } finally {
      await browser.close();
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    if (process.env.CLOUD_AGENT_CHECK_KEEP === '1') {
      console.log(`session ${kiloSessionId} kept in the local database for inspection`);
    } else {
      try {
        await deleteCheckSession(config, user.id, session.cloudAgentSessionId, kiloSessionId);
      } catch (error) {
        if (primaryError !== undefined) {
          // Keep the primary failure as the reported cause.
          console.error(
            `Cleanup also failed: ${error instanceof Error ? error.message : String(error)}`
          );
        } else {
          checkStage = 'cleanup';
          cleanupError = error;
        }
      }
    }
  }
  if (cleanupError !== undefined) throw cleanupError;
  console.log(`evidence ${evidenceDir}`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(`cloud_agent_check_failed code=${checkStage}_failed`);
  process.exitCode = 1;
});
