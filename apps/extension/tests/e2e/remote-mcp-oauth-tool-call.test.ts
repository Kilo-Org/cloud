/* eslint-disable import/no-nodejs-modules, max-lines */
import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { rm } from 'node:fs/promises';
import { z } from 'zod';
import { mockKiloApi, safeToolNames } from './kilo-api-fixture';
import {
  openSettings,
  launchExtensionContext,
  seedExtensionAuth,
  startFixtureServer,
} from './extension-context-fixture';
import {
  OAUTH_FIXTURE_ACCESS_TOKEN,
  OAUTH_FIXTURE_CLIENT_ID,
  readStoredServersJson,
  startOAuthMcpFixtureServer,
  writeStoredServers,
} from './remote-mcp-e2e-helpers';
import type { RecordedRequest } from './remote-mcp-e2e-helpers';

// Default Playwright timeout; the OAuth discovery walk needs the longer budget.
test.setTimeout(120_000);

const ACCESS_TOKEN = OAUTH_FIXTURE_ACCESS_TOKEN;
const CLIENT_ID = OAUTH_FIXTURE_CLIENT_ID;
const NEEDS_CREDENTIALS_MESSAGE =
  'This server needs credentials. Add a bearer token, a custom header, or OAuth in Edit.';

const storedOAuthStateSchema = z
  .object({
    // The SDK stamps the authorization-server origin it registered the client with.
    clientInformation: z
      .object({ client_id: z.string(), issuer: z.string().optional() })
      .loose()
      .optional(),
    tokens: z.object({ access_token: z.string(), token_type: z.string() }).loose().optional(),
  })
  .loose();

const storedServerSchema = z
  .object({
    auth: z.object({ oauth: storedOAuthStateSchema.optional(), type: z.string() }).loose(),
    displayName: z.string(),
    id: z.string(),
    lastError: z.string().optional(),
    status: z.string(),
  })
  .loose();

const storedStoreSchema = z.object({ servers: z.array(storedServerSchema) }).loose();

type StoredStore = z.infer<typeof storedStoreSchema>;
type StoredOAuthState = z.infer<typeof storedOAuthStateSchema>;

const readStoredStore = async (page: Page): Promise<StoredStore> =>
  storedStoreSchema.parse(JSON.parse(await readStoredServersJson(page)));

// Merge OAuth state into the single fixture server and persist the whole store.
const writeServerOAuthState = async (page: Page, patch: StoredOAuthState): Promise<void> => {
  const store = await readStoredStore(page);
  const servers: Record<string, unknown>[] = [];

  for (const server of store.servers) {
    servers.push({
      ...server,
      auth: { ...server.auth, oauth: { ...server.auth.oauth, ...patch }, type: 'oauth' },
    });
  }

  await writeStoredServers(page, { servers });
};

const readFixtureServerStatus = async (page: Page): Promise<string | undefined> => {
  const store = await readStoredStore(page);
  return store.servers.find(server => server.displayName === 'Fixture MCP')?.status;
};

const readFixtureServerLastError = async (page: Page): Promise<string | undefined> => {
  const store = await readStoredStore(page);
  return store.servers.find(server => server.displayName === 'Fixture MCP')?.lastError;
};

/** The requests that would open the authorization page. */
const authorizeRequests = (requests: readonly RecordedRequest[]): RecordedRequest[] =>
  requests.filter(request => request.method === 'GET' && request.path === '/authorize');

// Display name "Fixture MCP" -> slug "fixture-mcp" -> gateway tool name below.
const MAPPED_TOOL_NAME = 'mcp_fixture-mcp_get_weather';

// A two-turn Kilo API script: call the mapped MCP tool, then answer.
const turnMockConfig = {
  firstCompletionEvents: [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                function: {
                  arguments: JSON.stringify({ city: 'Skopje' }),
                  name: MAPPED_TOOL_NAME,
                },
                id: 'call_mcp_1',
                index: 0,
                type: 'function',
              },
            ],
          },
        },
      ],
    },
  ],
  secondCompletionEvents: [{ choices: [{ delta: { content: 'The weather in Skopje is 21C.' } }] }],
  // Both turns offer the safe tools plus the mapped MCP tool.
  toolNamesByCall: [
    [...safeToolNames, MAPPED_TOOL_NAME],
    [...safeToolNames, MAPPED_TOOL_NAME],
  ],
};

const openSidePanel = async (context: BrowserContext, extensionId: string): Promise<Page> => {
  const sidePanel = await context.newPage();
  await sidePanel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await seedExtensionAuth(sidePanel);
  await sidePanel.reload();
  return sidePanel;
};

/*
 * Add "Fixture MCP" with OAuth auth through the settings form and allow it in
 * safe mode. Saving connects; with no stored tokens the row settles on its
 * Connect control with no tools, so the caller seeds tokens before the turn.
 */
const addOAuthServerAndAllowInSafeMode = async (sidePanel: Page, url: string): Promise<void> => {
  await openSettings(sidePanel);
  await sidePanel.getByRole('button', { name: 'Add server' }).click();
  await sidePanel.getByLabel('Name').fill('Fixture MCP');
  await sidePanel.getByLabel('URL').fill(url);
  await sidePanel.getByLabel('Auth').selectOption('oauth');
  await sidePanel.getByRole('button', { name: 'Save' }).click();

  await expect(sidePanel.getByText('Fixture MCP')).toBeVisible();
  await expect(sidePanel.getByRole('button', { exact: true, name: 'Connect' })).toBeEnabled({
    timeout: 60_000,
  });

  await sidePanel.getByRole('button', { name: 'Edit Fixture MCP' }).click();
  const allowInSafeMode = sidePanel.getByLabel('Allow in safe mode');
  await expect(allowInSafeMode).not.toBeChecked();
  await allowInSafeMode.check();
  await expect(sidePanel.getByLabel('Enabled')).toBeChecked();
  await sidePanel.getByRole('button', { name: 'Save' }).click();

  // The second save also connects without tokens; wait for the row to settle.
  await expect(sidePanel.getByRole('button', { exact: true, name: 'Connect' })).toBeEnabled({
    timeout: 60_000,
  });
};

/*
 * Opening the panel connects every enabled server in the background (the chat
 * panel's load effect), so a reload with tokens already seeded caches the tool
 * and marks the server connected without touching the Connect control.
 */
const reloadUntilToolCached = async (sidePanel: Page): Promise<void> => {
  await sidePanel.reload();
  await expect
    .poll(
      async () => {
        const store = await readStoredStore(sidePanel);
        return store.servers.find(candidate => candidate.displayName === 'Fixture MCP')?.status;
      },
      { timeout: 60_000 }
    )
    .toBe('connected');

  await openSettings(sidePanel);
  await expect(sidePanel.getByText('1 tool')).toBeVisible({ timeout: 60_000 });
  await expect(sidePanel.getByRole('button', { name: 'Refresh' })).toBeVisible();
};

const sendWeatherTurn = async (sidePanel: Page): Promise<void> => {
  await sidePanel.getByRole('button', { name: 'Close settings' }).click();
  await sidePanel.getByLabel('Message agent').fill('What is the weather in Skopje?');
  await sidePanel.getByLabel('Message agent').press('Enter');
};

test('a model-initiated OAuth tool call asks for credentials and records that the server needs them', async () => {
  const fixture = await startFixtureServer();
  const mcp = await startOAuthMcpFixtureServer();
  const { context, extensionId, userDataDir } = await launchExtensionContext();

  try {
    await mockKiloApi(context, turnMockConfig);

    const page = await context.newPage();
    await page.goto(fixture.url);

    const sidePanel = await openSidePanel(context, extensionId);
    await addOAuthServerAndAllowInSafeMode(sidePanel, mcp.url);

    await writeServerOAuthState(sidePanel, {
      clientInformation: { client_id: CLIENT_ID },
      tokens: { access_token: ACCESS_TOKEN, token_type: 'Bearer' },
    });
    await reloadUntilToolCached(sidePanel);

    /*
     * Revoke the token without reloading: the panel keeps the connected server
     * and its cached tool, so the turn offers the tool and the call itself is
     * what fails — the branch under test.
     */
    await writeServerOAuthState(sidePanel, {
      tokens: { access_token: 'revoked-token', token_type: 'Bearer' },
    });

    // Only the turn's own requests matter, so drop the setup traffic first.
    mcp.requests.length = 0;
    await sendWeatherTurn(sidePanel);

    const toolRow = sidePanel
      .getByText(`${MAPPED_TOOL_NAME} failed`)
      .locator('xpath=ancestor::details[1]');
    await expect(toolRow).toBeVisible({ timeout: 60_000 });
    await toolRow.getByText(`${MAPPED_TOOL_NAME} failed`).click();
    await expect(toolRow.getByText('Error')).toBeVisible();
    await expect(toolRow.getByText(NEEDS_CREDENTIALS_MESSAGE)).toBeVisible();

    // The failure persists as needs-sign-in so the next Connect can act on it.
    await expect
      .poll(() => readFixtureServerStatus(sidePanel), { timeout: 30_000 })
      .toBe('needs_auth');

    // The row shows why it needs credentials, not a bare Connect control.
    await expect
      .poll(() => readFixtureServerLastError(sidePanel), { timeout: 30_000 })
      .toBe(NEEDS_CREDENTIALS_MESSAGE);

    // The sign-in step stays with the settings Connect flow; this path asks for credentials.
    expect(authorizeRequests(mcp.requests)).toStrictEqual([]);
    // Discovery still ran: the 401's resource-metadata pointer was followed before the flow stopped.
    expect(mcp.requests.map(request => `${request.method} ${request.path}`)).toContain(
      'GET /.well-known/oauth-protected-resource'
    );
  } finally {
    await context.close();
    await mcp.close();
    await fixture.close();
    await rm(userDataDir, { force: true, recursive: true });
  }
});

test('a model-initiated OAuth tool call runs with stored tokens', async () => {
  const fixture = await startFixtureServer();
  const mcp = await startOAuthMcpFixtureServer();
  const { context, extensionId, userDataDir } = await launchExtensionContext();

  try {
    await mockKiloApi(context, turnMockConfig);

    const page = await context.newPage();
    await page.goto(fixture.url);

    const sidePanel = await openSidePanel(context, extensionId);
    await addOAuthServerAndAllowInSafeMode(sidePanel, mcp.url);

    await writeServerOAuthState(sidePanel, {
      clientInformation: { client_id: CLIENT_ID },
      tokens: { access_token: ACCESS_TOKEN, token_type: 'Bearer' },
    });
    await reloadUntilToolCached(sidePanel);

    mcp.requests.length = 0;
    await sendWeatherTurn(sidePanel);

    // The tool row renders the fixture's JSON result.
    const toolRow = sidePanel
      .getByText(`${MAPPED_TOOL_NAME} completed`)
      .locator('xpath=ancestor::details[1]');
    await expect(toolRow).toBeVisible({ timeout: 60_000 });
    await toolRow.getByText(`${MAPPED_TOOL_NAME} completed`).click();
    await expect(toolRow.getByText(String.raw`{\"city\":\"Skopje\",\"tempC\":21}`)).toBeVisible();
    await expect(sidePanel.getByText('The weather in Skopje is 21C.')).toBeVisible();

    // The call carried the stored bearer token, and no authorization page was requested.
    expect(mcp.requests.length).toBeGreaterThan(0);
    expect(mcp.requests.map(request => request.authorization)).toContain(`Bearer ${ACCESS_TOKEN}`);
    expect(authorizeRequests(mcp.requests)).toStrictEqual([]);
  } finally {
    await context.close();
    await mcp.close();
    await fixture.close();
    await rm(userDataDir, { force: true, recursive: true });
  }
});

test('editing an OAuth server keeps its stored credentials', async () => {
  const fixture = await startFixtureServer();
  const mcp = await startOAuthMcpFixtureServer();
  const { context, extensionId, userDataDir } = await launchExtensionContext();

  try {
    await mockKiloApi(context, turnMockConfig);

    const page = await context.newPage();
    await page.goto(fixture.url);

    const sidePanel = await openSidePanel(context, extensionId);
    await addOAuthServerAndAllowInSafeMode(sidePanel, mcp.url);

    await writeServerOAuthState(sidePanel, {
      clientInformation: { client_id: CLIENT_ID },
      tokens: { access_token: ACCESS_TOKEN, token_type: 'Bearer' },
    });
    await reloadUntilToolCached(sidePanel);

    // Only the edit's own requests matter, so drop the setup traffic first.
    mcp.requests.length = 0;

    await sidePanel.getByRole('button', { name: 'Edit Fixture MCP' }).click();
    await sidePanel.getByLabel('Name').fill('Fixture MCP Renamed');
    await sidePanel.getByRole('button', { name: 'Save' }).click();

    await expect(sidePanel.getByText('Fixture MCP Renamed')).toBeVisible();
    // Saving reconnects, so the row must settle with its stored token, not a Connect control.
    await expect(sidePanel.getByRole('button', { name: 'Refresh' })).toBeEnabled({
      timeout: 60_000,
    });

    const store = await readStoredStore(sidePanel);
    const edited = store.servers.find(server => server.displayName === 'Fixture MCP Renamed');
    expect(edited?.auth.oauth?.tokens?.access_token).toBe(ACCESS_TOKEN);
    expect(edited?.auth.oauth?.clientInformation?.client_id).toBe(CLIENT_ID);
    // The edit reused the stored client and token, so it never opened the authorization page.
    expect(authorizeRequests(mcp.requests)).toStrictEqual([]);
  } finally {
    await context.close();
    await mcp.close();
    await fixture.close();
    await rm(userDataDir, { force: true, recursive: true });
  }
});

test('changing a server URL drops its saved credentials', async () => {
  const fixture = await startFixtureServer();
  const mcp = await startOAuthMcpFixtureServer();
  const other = await startOAuthMcpFixtureServer();
  const { context, extensionId, userDataDir } = await launchExtensionContext();

  try {
    await mockKiloApi(context, turnMockConfig);

    const page = await context.newPage();
    await page.goto(fixture.url);

    const sidePanel = await openSidePanel(context, extensionId);
    await addOAuthServerAndAllowInSafeMode(sidePanel, mcp.url);

    await writeServerOAuthState(sidePanel, {
      clientInformation: { client_id: CLIENT_ID },
      tokens: { access_token: ACCESS_TOKEN, token_type: 'Bearer' },
    });
    await reloadUntilToolCached(sidePanel);

    // Only the edit's own requests matter, so drop the setup traffic first.
    mcp.requests.length = 0;
    other.requests.length = 0;

    await sidePanel.getByRole('button', { name: 'Edit Fixture MCP' }).click();
    await sidePanel.getByLabel('URL').fill(other.url);
    await sidePanel.getByRole('button', { name: 'Save' }).click();

    /*
     * The auth type survives the edit but the credentials belong to the origin
     * that issued them, so the saved server has no token left and saving
     * reconnects without one.
     */
    await expect(sidePanel.getByRole('button', { exact: true, name: 'Connect' })).toBeEnabled({
      timeout: 60_000,
    });

    const store = await readStoredStore(sidePanel);
    const edited = store.servers.find(server => server.displayName === 'Fixture MCP');
    expect(edited?.auth.oauth?.tokens).toBeUndefined();
    /*
     * The saved edit dropped the whole OAuth state, so the reconnect had to
     * register a fresh client: the stored one is stamped with the new origin,
     * not the seeded registration the old server was using.
     */
    expect(edited?.auth.oauth?.clientInformation?.issuer).toBe(new URL(other.url).origin);

    // The reconnect did reach the new origin, and the old origin's token never did.
    expect(other.requests.length).toBeGreaterThan(0);
    expect(other.requests.map(request => request.authorization)).not.toContain(
      `Bearer ${ACCESS_TOKEN}`
    );
    // The edit never opened the authorization page on the server it replaced.
    expect(authorizeRequests(mcp.requests)).toStrictEqual([]);
  } finally {
    await context.close();
    await mcp.close();
    await other.close();
    await fixture.close();
    await rm(userDataDir, { force: true, recursive: true });
  }
});
