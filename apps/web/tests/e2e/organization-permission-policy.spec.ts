import { expect, test } from '@chromatic-com/playwright';
import type { Browser, BrowserContext, Locator, Page, TestInfo } from '@playwright/test';
import { createDrizzleClient } from '@kilocode/db/client';
import { kilocode_users, organization_memberships } from '@kilocode/db/schema';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { and, eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import type { PermissionPolicyExecutionOs } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { permissionPolicyTest } from './organization-permission-policy-fixture';

const organizationId = '9d278969-5453-4ae3-a51f-a8d2274a7b56';

test.describe('organization permission policy API', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('authenticates before conditional policy validation', async ({ request }) => {
    const response = await request.get(`/api/organizations/${organizationId}/policy/permission`, {
      headers: { 'If-None-Match': '*' },
    });

    expect(response.status()).toBe(401);
    expect(response.headers()['cache-control']).toBe('private, no-store');
    expect(response.headers().etag).toBeUndefined();
  });
});

test.describe('profile client context API', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('requires authentication for opt-in client context', async ({ request }) => {
    const response = await request.get('/api/profile?client_context=v1', { maxRedirects: 0 });

    expect(response.status()).toBe(401);
    expect(response.headers()['cache-control']).toBe('private, no-store');
  });
});

const policyNames = {
  browser: 'Browser approval',
  privacy: 'Privacy',
  unlinked: 'Unlinked tool policy',
  groupAllow: 'Group browser allow',
  telemetry: 'Telemetry only',
  dollarValues: 'Dollar values only',
  neutral: 'Neutral configuration',
  shared: 'Shared group policy',
} as const;

const defaultAgentPermissions = {
  tools: {},
  by_os: { linux: { tools: {} }, macos: { tools: {} }, windows: { tools: {} } },
};

const browserDocument = {
  tools: { browser_open: 'ask' },
  by_os: { windows: { tools: { browser_open: 'deny' } } },
};
const editedDefaultDocument = { ...browserDocument, tools: { edit: 'ask' } };
const privacyDocument = {
  disable_telemetry: true,
  hide_session_dollar_values: true,
  disable_client_byok: true,
};
const unlinkedDocument = { tools: { websearch: 'deny' } };
const groupAllowDocument = { tools: { browser_open: 'allow' } };
const telemetryDocument = { disable_telemetry: true };
const dollarValuesDocument = { hide_session_dollar_values: true };
const neutralDocument = {};
const sharedInitialDocument = { tools: { edit: 'ask' } };
const sharedEditedDocument = { tools: { edit: 'deny' } };

const browserAskLayer = { schema_version: 1, tools: { browser_open: 'ask' } };
const browserDenyLayer = { schema_version: 1, tools: { browser_open: 'deny' } };
const browserAllowLayer = { schema_version: 1, tools: { browser_open: 'allow' } };
const editDenyLayer = { schema_version: 1, tools: { edit: 'deny' } };
const combinedClientFlags = { ...telemetryDocument, ...dollarValuesDocument };

type NamedPolicyKind = 'agent_permissions' | 'client_configuration';
type Attachment = { type: 'default' } | { type: 'group'; groupId: string };
type NamedPolicyRecord = {
  id: string;
  name: string;
  kind: NamedPolicyKind;
  document: unknown;
  attachments: Attachment[];
};
type PolicyFixture = {
  readNamedPolicies: () => Promise<NamedPolicyRecord[]>;
  readRevision: () => Promise<number>;
};

const button = (scope: Page | Locator, name: string) =>
  scope.getByRole('button', { name, exact: true });
const activeDrawer = (page: Page) => page.getByRole('dialog', { name: 'Drawer panel' }).last();
const groupsPath = (organization: { id: string }) => `/organizations/${organization.id}/groups`;

async function signInAs(page: Page, email: string, callbackPath: string) {
  const signIn = new URLSearchParams({ fakeUser: email, callbackPath });
  await page.goto(`/users/sign_in?${signIn}`);
  await page.waitForURL(url => url.pathname === callbackPath, { timeout: 60_000 });
}

async function signInWithSessionCookie(
  page: Page,
  baseURL: string | undefined,
  sessionCookie: string,
  callbackPath: string
) {
  if (!baseURL) throw new Error('Playwright baseURL is required');
  const separator = sessionCookie.indexOf('=');
  await page.context().addCookies([
    {
      name: sessionCookie.slice(0, separator),
      value: sessionCookie.slice(separator + 1),
      url: baseURL,
    },
  ]);
  const createPolicy = button(page, 'Create policy');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.goto(callbackPath);
    try {
      await createPolicy.waitFor({ state: 'visible', timeout: 5_000 });
      return;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
}

async function closeDrawer(page: Page) {
  await activeDrawer(page).getByRole('button', { name: 'Close drawer' }).click();
  await expect(page.getByRole('dialog', { name: 'Drawer panel' })).toHaveCount(0);
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`);
  await expect(activeDrawer(page).getByRole('button', { name: 'Close drawer' })).toBeInViewport({
    ratio: 1,
  });
  await page.screenshot({
    path,
    animations: 'disabled',
    style: '[data-sonner-toaster] { visibility: hidden; }',
  });
  await testInfo.attach(name, { path, contentType: 'image/png' });
}

const policyRow = (page: Page, name: string) =>
  page.getByRole('listitem').filter({ has: button(page, `Edit ${name}`) });

async function openPolicyCreator(page: Page, kind: NamedPolicyKind) {
  await button(page, 'Create policy').click();
  await expect(activeDrawer(page)).toHaveCount(0);
  await page
    .getByRole('dialog')
    .getByRole('button', {
      name: kind === 'agent_permissions' ? /^Agent permissions / : /^Client configuration /,
    })
    .click();
  const drawer = activeDrawer(page);
  await expect(drawer.getByRole('heading', { name: 'Create policy', exact: true })).toBeVisible();
  await expect(drawer.getByLabel('Kind', { exact: true })).toHaveCount(0);
  return drawer;
}

async function openPolicyJson(drawer: Locator) {
  const tab = drawer.getByRole('tab', { name: 'Raw JSON', exact: true });
  if (await tab.count()) {
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  }
  return drawer.getByLabel('Policy JSON', { exact: true });
}

async function createNamedPolicy(
  page: Page,
  name: string,
  kind: NamedPolicyKind,
  document: unknown
) {
  const drawer = await openPolicyCreator(page, kind);
  await drawer.getByLabel('Name', { exact: true }).fill(name);
  if (kind === 'agent_permissions') {
    const json = await openPolicyJson(drawer);
    await json.fill(JSON.stringify(document, null, 2));
  } else {
    await expect(drawer.getByRole('tab', { name: 'Raw JSON', exact: true })).toHaveCount(0);
    const flags = z
      .object({
        disable_auto_approve: z.boolean().optional(),
        disable_telemetry: z.boolean().optional(),
        hide_session_dollar_values: z.boolean().optional(),
        disable_client_byok: z.boolean().optional(),
      })
      .strict()
      .parse(document);
    for (const [label, checked] of [
      ['Disable auto-approve', flags.disable_auto_approve],
      ['Disable telemetry', flags.disable_telemetry],
      ['Hide session costs', flags.hide_session_dollar_values],
      ['Disable client BYOK', flags.disable_client_byok],
    ] as const) {
      await drawer.getByRole('checkbox', { name: new RegExp(`^${label}`) }).setChecked(!!checked);
    }
  }
  await button(drawer, 'Create policy').click();
  await expect(drawer).toHaveCount(0);
  await expect(policyRow(page, name)).toBeVisible();
}

async function selectGroupPolicy(page: Page, label: string, name: string) {
  await activeDrawer(page).getByRole('combobox', { name: label, exact: true }).click();
  await page.getByRole('option', { name, exact: true }).click();
}

async function selectEditorOption(page: Page, scope: Locator, label: string, option: string) {
  await scope.getByRole('combobox', { name: label, exact: true }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

async function saveGroup(page: Page, label = 'Save changes') {
  await button(activeDrawer(page), label).click();
  await expect(activeDrawer(page)).toHaveCount(0, { timeout: 20_000 });
}

const attachmentKeys = (attachments: Attachment[]) =>
  attachments
    .map(attachment => (attachment.type === 'default' ? 'default' : `group:${attachment.groupId}`))
    .sort();

async function expectPolicyAttachments(
  fixture: PolicyFixture,
  name: string,
  expected: Attachment[]
) {
  await expect
    .poll(
      async () => {
        const policy = (await fixture.readNamedPolicies()).find(policy => policy.name === name);
        return policy ? attachmentKeys(policy.attachments) : null;
      },
      { timeout: 20_000 }
    )
    .toEqual(attachmentKeys(expected));
}

type PolicyRequestOptions = { etag?: string; encoding?: 'identity' | 'br' };

type MemberPolicyClient = {
  context: BrowserContext;
  contextPage: Page;
  getPolicy: (
    os?: PermissionPolicyExecutionOs,
    options?: PolicyRequestOptions
  ) => Promise<Response>;
};

/**
 * The legacy organization bearer the permission-policy receiver admits, signed here because the
 * Web app's organization-user-token route now mints UTS scopes instead.
 */
async function legacyOrganizationBearer(email: string, organizationId: string): Promise<string> {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error('NEXTAUTH_SECRET is required to sign an e2e organization bearer');
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString)
    throw new Error('POSTGRES_URL is required to sign an e2e organization bearer');
  const { db, pool } = createDrizzleClient({
    connectionString,
    poolConfig: { max: 1 },
  });
  let user: { id: string; pepper: string | null; role: string } | undefined;
  try {
    const rows = await db
      .select({
        id: kilocode_users.id,
        pepper: kilocode_users.api_token_pepper,
        role: organization_memberships.role,
      })
      .from(kilocode_users)
      .innerJoin(
        organization_memberships,
        and(
          eq(organization_memberships.kilo_user_id, kilocode_users.id),
          eq(organization_memberships.organization_id, organizationId)
        )
      )
      .where(eq(kilocode_users.google_user_email, email))
      .limit(1);
    user = rows[0];
  } finally {
    await pool.end();
  }
  if (!user) throw new Error(`No organization member found for ${email}`);
  return jwt.sign(
    {
      kiloUserId: user.id,
      apiTokenPepper: user.pepper,
      env: 'development',
      version: KILO_TOKEN_VERSION,
      organizationId,
      organizationRole: user.role,
    },
    secret,
    { algorithm: 'HS256', expiresIn: 900 }
  );
}

async function createMemberPolicyClient(params: {
  browser: Browser;
  baseURL: string | undefined;
  email: string;
  pagePath: string;
  organization: { id: string };
}): Promise<MemberPolicyClient> {
  if (!params.baseURL) throw new Error('Playwright baseURL is required.');
  const baseURL = params.baseURL;
  const context = await params.browser.newContext({ baseURL });
  const contextPage = await context.newPage();
  await signInAs(contextPage, params.email, params.pagePath);
  await expect(contextPage.getByRole('heading', { name: 'Groups', exact: true })).toBeVisible();

  const organizationApi = new URL(`/api/organizations/${params.organization.id}/`, baseURL);
  // The Web app no longer mints a legacy organization bearer, and the permission-policy
  // receiver still admits one, so this fixture signs that exact token locally.
  const token = await legacyOrganizationBearer(params.email, params.organization.id);

  function getPolicy(
    os?: PermissionPolicyExecutionOs,
    { etag, encoding = 'br' }: PolicyRequestOptions = {}
  ) {
    const url = new URL('policy/permission', organizationApi);
    if (os) url.searchParams.set('os', os);
    const headers = new Headers({ Authorization: `Bearer ${token}`, 'Accept-Encoding': encoding });
    if (etag) headers.set('If-None-Match', etag);
    return fetch(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  }

  return { context, contextPage, getPolicy };
}

function expectPolicyResponseHeaders(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store, no-transform');
  expect(response.headers.get('content-type')).toBe('application/vnd.kilo.permission-policy+json');
  expect(response.headers.get('content-encoding')).toBeNull();
  return z
    .string()
    .regex(/^"[^"]+"$/)
    .parse(response.headers.get('etag'));
}

async function expectPolicyNotModified(response: Response, etag: string) {
  expect(response.status).toBe(304);
  expect(response.headers.get('etag')).toBe(etag);
  expect(response.headers.get('cache-control')).toBe('private, no-store, no-transform');
  expect(response.headers.get('content-encoding')).toBeNull();
  expect((await response.arrayBuffer()).byteLength).toBe(0);
}

async function expectPolicyRevalidation(client: MemberPolicyClient, brEtag: string) {
  const identity = await client.getPolicy('linux', { encoding: 'identity' });
  expect(expectPolicyResponseHeaders(identity)).toBe(brEtag);
  await identity.arrayBuffer();

  for (const encoding of ['identity', 'br'] as const) {
    await expectPolicyNotModified(
      await client.getPolicy('linux', { etag: brEtag, encoding }),
      brEtag
    );
  }

  for (const etag of [`W/${brEtag}`, '"different-permission-policy"']) {
    const response = await client.getPolicy('linux', { etag, encoding: 'br' });
    expect(expectPolicyResponseHeaders(response)).toBe(brEtag);
    await response.arrayBuffer();
  }
}

async function expectMemberPolicyResponse(params: {
  response: Response;
  organization: { id: string };
  revision: number;
  layers: unknown[];
  clientConfiguration?: unknown;
}) {
  const etag = expectPolicyResponseHeaders(params.response);
  const body = await params.response.json();
  expect(body).toMatchObject({
    schema_version: 1,
    organization_id: params.organization.id,
    managed: true,
    revision: params.revision,
    max_age_seconds: expect.any(Number),
  });
  const layers = body.policy.agent_permissions?.layers ?? [];
  expect(layers.map((layer: unknown) => JSON.stringify(layer)).sort()).toEqual(
    params.layers.map(layer => JSON.stringify(layer)).sort()
  );
  if (params.clientConfiguration) {
    expect(body.policy.client_configuration).toEqual(params.clientConfiguration);
  } else {
    expect(body.policy).not.toHaveProperty('client_configuration');
  }
  return { body, etag };
}

permissionPolicyTest.describe('Enterprise organization lock API', () => {
  permissionPolicyTest.use({ storageState: { cookies: [], origins: [] } });
  permissionPolicyTest.skip(
    process.env.E2E_ORGANIZATION_PERMISSION_POLICY !== 'true',
    'Requires the isolated Enterprise permission policy E2E invocation.'
  );

  permissionPolicyTest(
    'reports organization locks only for opted-in profiles and recovers after clearing a lock',
    { tag: '@permission-policy-write' },
    async ({ baseURL, permissionFixture }) => {
      permissionPolicyTest.setTimeout(90_000);
      if (!baseURL) throw new Error('Playwright baseURL is required.');
      const { member, managed, disabled } = permissionFixture;

      // Keep the device code and bearer out of Playwright's HTTP traces.
      const deviceCode = await permissionFixture.seedApprovedMemberDeviceCode();
      const exchange = await fetch(new URL('/api/device-auth/token', baseURL), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceCode }),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      expect(exchange.status).toBe(200);
      const credential = z
        .object({ token: z.string().min(1), status: z.literal('approved') })
        .safeParse(await exchange.json());
      if (!credential.success) throw new Error('Expected an approved device bearer');

      const getProfile = (path: string) =>
        fetch(new URL(path, baseURL), {
          headers: { Authorization: `Bearer ${credential.data.token}` },
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        });
      async function readPlainProfile(): Promise<unknown> {
        const response = await getProfile('/api/profile');
        expect(response.status).toBe(200);
        return response.json();
      }
      const plainProfile = await readPlainProfile();
      expect(plainProfile).toHaveProperty('user.id', member.id);
      expect(plainProfile).toHaveProperty('hasPersonalAccount', true);
      expect(plainProfile).not.toHaveProperty('clientContext');

      const optedInProfileSchema = z.looseObject({
        clientContext: z.strictObject({
          status: z.literal('available'),
          lockedOrganizationId: z.uuid().nullable(),
          lockedOrganization: z
            .strictObject({ name: z.string(), status: z.enum(['available', 'access_blocked']) })
            .optional(),
          organizations: z.array(z.strictObject({ id: z.uuid(), managed: z.boolean() })),
        }),
      });
      async function expectClientContext(
        lockedOrganization: typeof managed | null,
        bothManaged: boolean
      ) {
        const response = await getProfile('/api/profile?client_context=v1');
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        const { clientContext, ...profile } = optedInProfileSchema.parse(await response.json());
        expect(
          isDeepStrictEqual(profile, plainProfile),
          'legacy profile fields are unchanged'
        ).toBe(true);
        expect(clientContext.lockedOrganizationId).toBe(lockedOrganization?.id ?? null);
        if (lockedOrganization) {
          expect(clientContext.lockedOrganization).toEqual({
            name: lockedOrganization.name,
            status: 'available',
          });
        } else {
          expect(clientContext).not.toHaveProperty('lockedOrganization');
        }
        expect(clientContext.organizations).toHaveLength(2);
        expect(clientContext.organizations).toEqual(
          expect.arrayContaining([
            { id: managed.id, managed: true },
            { id: disabled.id, managed: bothManaged },
          ])
        );
      }

      const clearManagedLock = await permissionFixture.attachOrganizationLock(managed.id);
      const clearSecondLock = await permissionFixture.attachOrganizationLock(disabled.id);
      await expectClientContext(managed, false);
      expect(isDeepStrictEqual(await readPlainProfile(), plainProfile)).toBe(true);

      await permissionFixture.allowPermissionPolicyForDisabledOrganization();
      const conflict = await getProfile('/api/profile?client_context=v1');
      expect(conflict.status).toBe(409);
      expect(conflict.headers.get('cache-control')).toBe('private, no-store');
      const conflictingOrganizations = z
        .strictObject({
          code: z.literal('ORGANIZATION_LOCK_CONFLICT'),
          error: z.literal(
            'More than one organization restricts this account to exclusive use. Ask an administrator of one of those organizations to remove the restriction or arrange your removal from the organization.'
          ),
          organizations: z.array(z.strictObject({ id: z.uuid(), name: z.string() })).length(2),
        })
        .parse(await conflict.json()).organizations;
      expect(conflictingOrganizations).toEqual(expect.arrayContaining([managed, disabled]));
      expect(isDeepStrictEqual(await readPlainProfile(), plainProfile)).toBe(true);

      await clearSecondLock();
      await expectClientContext(managed, true);
      await clearManagedLock();
      await expectClientContext(null, true);
    }
  );
});

permissionPolicyTest.describe('Enterprise named permission policy editor', () => {
  permissionPolicyTest.use({ storageState: { cookies: [], origins: [] } });
  permissionPolicyTest.skip(
    process.env.E2E_ORGANIZATION_PERMISSION_POLICY !== 'true',
    'Requires the isolated Enterprise permission policy E2E invocation.'
  );

  permissionPolicyTest(
    'authors schema v2 policies and recovers from stale attachments',
    { tag: '@permission-policy-write' },
    async ({ baseURL, browser, page, permissionFixture }) => {
      permissionPolicyTest.skip(
        process.env.ORG_PERMISSION_POLICY_V2 !== 'on',
        'Requires ORG_PERMISSION_POLICY_V2=on.'
      );
      permissionPolicyTest.setTimeout(180_000);
      const { admin, member, managed, group } = permissionFixture;
      const attachedLegacyName = 'Attached schema v1 policy';
      const unattachedLegacyName = 'Unattached schema v1 policy';
      await permissionFixture.seedLegacyAgentPolicy(attachedLegacyName, true);
      await permissionFixture.seedLegacyAgentPolicy(unattachedLegacyName);
      await signInWithSessionCookie(
        page,
        baseURL,
        await permissionFixture.browserSessionCookie(admin.id),
        groupsPath(managed)
      );

      for (const name of [attachedLegacyName, unattachedLegacyName]) {
        const row = policyRow(page, name);
        await expect(row).toContainText('Inactive schema 1');
        await expect(button(row, `Edit ${name}`)).toBeDisabled();
      }

      const currentName = 'Schema v2 browser policy';
      const currentDocument = {
        tools: { browser_open: 'ask' },
        shell: {
          allowed_shells: ['bash', 'zsh'],
          fallback: 'deny',
          rules: [{ pattern: 'git status*', action: 'allow' }],
        },
        mcp_tools: {
          fallback: 'ask',
          rules: [{ pattern: 'search*', action: 'allow', server: { url: 'https://mcp.test/*' } }],
        },
        custom_tools: {
          fallback: 'deny',
          rules: [{ pattern: 'deploy*', action: 'deny', source: 'project' }],
        },
        by_os: { windows: { tools: { browser_open: 'deny' } } },
      };
      const initialCurrentDocument = {
        ...currentDocument,
        custom_tools: {
          ...currentDocument.custom_tools,
          rules: [{ ...currentDocument.custom_tools.rules[0], action: 'ask' }],
        },
      };
      const currentEditor = await openPolicyCreator(page, 'agent_permissions');
      await currentEditor.getByLabel('Name', { exact: true }).fill(currentName);
      const currentJson = await openPolicyJson(currentEditor);
      await currentJson.fill(JSON.stringify(initialCurrentDocument, null, 2));
      await currentEditor.getByRole('tab', { name: 'Rules', exact: true }).click();
      const currentMcp = currentEditor.getByRole('region', { name: 'MCP tools' });
      await expect(currentMcp).toContainText('not verified server identity');
      await expect(currentMcp).toContainText('local MCP allows are name-only');
      await expect(currentMcp.getByRole('combobox', { name: 'Fallback' })).toHaveText('Ask');
      await expect(currentMcp.getByLabel('Name or glob')).toHaveValue('search*');
      await expect(currentMcp.getByLabel('Remote MCP URL constraint')).toHaveValue(
        'https://mcp.test/*'
      );
      const currentCustom = currentEditor.getByRole('region', { name: 'Custom tools' });
      await expect(currentCustom.getByRole('combobox', { name: 'Fallback' })).toHaveText('Deny');
      await expect(currentCustom.getByRole('combobox', { name: 'Source constraint' })).toHaveText(
        'Tool file'
      );
      await selectEditorOption(page, currentCustom.getByRole('listitem'), 'Action', 'Deny');
      await expect(currentCustom).toContainText('This source constraint narrows the deny');
      await currentEditor.getByRole('tab', { name: 'Raw JSON', exact: true }).click();
      expect(JSON.parse(await currentEditor.getByLabel('Policy JSON').inputValue())).toEqual(
        currentDocument
      );
      await button(currentEditor, 'Create policy').click();
      await expect(currentEditor).toHaveCount(0);
      await expect(policyRow(page, currentName)).toBeVisible();
      const current = (await permissionFixture.readNamedPolicies()).find(
        policy => policy.name === currentName
      );
      expect(current).toMatchObject({ schema_version: 2, document: currentDocument });

      const stagedName = 'Staged schema v2 policy';
      const stagedDocument = {
        tools: {},
        mcp_tools: {
          fallback: 'deny',
          rules: [
            {
              pattern: 'catalog_*',
              action: 'deny',
              server: { url: 'https://mcp.test/catalog/*' },
            },
            { pattern: 'local_*', action: 'allow' },
          ],
        },
        custom_tools: {
          fallback: 'allow',
          rules: [
            { pattern: 'deploy_*', action: 'deny', source: 'project' },
            { pattern: 'lint_*', action: 'ask', source: 'plugin' },
          ],
        },
        by_os: {
          linux: { tools: {} },
          macos: { tools: {} },
          windows: {
            tools: {},
            mcp_tools: {
              fallback: 'ask',
              rules: [{ pattern: 'windows_*', action: 'deny' }],
            },
          },
        },
      };

      async function authorStagedPolicy(editor: Locator) {
        await editor.getByLabel('Name', { exact: true }).fill(stagedName);
        const mcp = editor.getByRole('region', { name: 'MCP tools' });
        await button(mcp, 'Add for All OS').click();
        await selectEditorOption(page, mcp, 'Fallback', 'Deny');
        await button(mcp, 'Add rule').click();
        let mcpRules = mcp.getByRole('listitem');
        await mcpRules.nth(0).getByLabel('Name or glob').fill('local_*');
        await selectEditorOption(page, mcpRules.nth(0), 'Action', 'Allow');
        await button(mcp, 'Add rule').click();
        mcpRules = mcp.getByRole('listitem');
        await mcpRules.nth(1).getByLabel('Name or glob').fill('catalog_*');
        await selectEditorOption(page, mcpRules.nth(1), 'Action', 'Deny');
        await mcpRules
          .nth(1)
          .getByLabel('Remote MCP URL constraint')
          .fill('https://mcp.test/catalog/*');
        await expect(mcpRules.nth(1)).toContainText('This URL constraint narrows the deny');
        await button(mcp, 'Move MCP tools rule 2 up').click();
        await expect(mcpRules.nth(0).getByLabel('Name or glob')).toHaveValue('catalog_*');
        await expect(mcpRules.nth(1).getByLabel('Name or glob')).toHaveValue('local_*');

        const custom = editor.getByRole('region', { name: 'Custom tools' });
        await button(custom, 'Add for All OS').click();
        await selectEditorOption(page, custom, 'Fallback', 'Allow');
        await button(custom, 'Add rule').click();
        let customRules = custom.getByRole('listitem');
        await customRules.nth(0).getByLabel('Name or glob').fill('deploy_*');
        await selectEditorOption(page, customRules.nth(0), 'Action', 'Deny');
        await selectEditorOption(page, customRules.nth(0), 'Source constraint', 'Tool file');
        await expect(customRules.nth(0)).toContainText('This source constraint narrows the deny');
        await button(custom, 'Add rule').click();
        customRules = custom.getByRole('listitem');
        await customRules.nth(1).getByLabel('Name or glob').fill('lint_*');
        await selectEditorOption(page, customRules.nth(1), 'Action', 'Ask');
        await selectEditorOption(page, customRules.nth(1), 'Source constraint', 'Plugin');

        await selectEditorOption(page, editor, 'Operating system', 'Windows');
        await button(mcp, 'Add for Windows').click();
        await button(mcp, 'Add rule').click();
        await mcp.getByRole('listitem').getByLabel('Name or glob').fill('windows_*');
        await selectEditorOption(page, mcp.getByRole('listitem'), 'Action', 'Deny');
        await selectEditorOption(page, editor, 'Operating system', 'All OS');
        await expect(
          editor
            .getByRole('region', { name: 'MCP tools' })
            .getByRole('listitem')
            .nth(0)
            .getByLabel('Name or glob')
        ).toHaveValue('catalog_*');
      }

      const groupBefore = await permissionFixture.readGroup(group.name);
      if (!groupBefore) throw new Error('Expected seeded group');
      const beforeDraft = await permissionFixture.readNamedPolicies();
      await button(page, `Edit ${group.name}`).click();
      await selectGroupPolicy(page, 'Agent permissions', 'Create agent permissions policy');
      await button(activeDrawer(page), 'Configure agent permissions policy').click();
      let editor = activeDrawer(page);
      await authorStagedPolicy(editor);
      await button(editor, 'Apply').click();
      expect(await permissionFixture.readNamedPolicies()).toEqual(beforeDraft);
      await closeDrawer(page);
      expect(await permissionFixture.readNamedPolicies()).toEqual(beforeDraft);

      await button(page, `Edit ${group.name}`).click();
      await selectGroupPolicy(page, 'Agent permissions', 'Create agent permissions policy');
      await button(activeDrawer(page), 'Configure agent permissions policy').click();
      editor = activeDrawer(page);
      await authorStagedPolicy(editor);
      await button(editor, 'Apply').click();
      await saveGroup(page);
      expect((await permissionFixture.readGroup(group.name))?.policies).toEqual(
        groupBefore.policies
      );
      const staged = (await permissionFixture.readNamedPolicies()).find(
        policy => policy.name === stagedName
      );
      expect(staged).toMatchObject({
        schema_version: 2,
        document: stagedDocument,
        attachments: [{ type: 'group', groupId: group.id }],
      });

      const client = await createMemberPolicyClient({
        browser,
        baseURL,
        email: member.email,
        pagePath: groupsPath(managed),
        organization: managed,
      });
      try {
        const unavailable = await client.getPolicy('windows');
        expect(unavailable.status).toBe(500);
        expect(unavailable.headers.get('etag')).toBeNull();

        const defaults = page.getByRole('list', { name: 'Default policies' });
        await button(defaults, `Agent permissions ${attachedLegacyName}`).click();
        await selectGroupPolicy(page, 'Agent permissions', currentName);
        await saveGroup(page);
        await expectPolicyAttachments(permissionFixture, attachedLegacyName, []);
        await expectPolicyAttachments(permissionFixture, currentName, [{ type: 'default' }]);

        const expectedBase = [
          {
            schema_version: 2,
            tools: currentDocument.tools,
            shell: currentDocument.shell,
            mcp_tools: currentDocument.mcp_tools,
            custom_tools: currentDocument.custom_tools,
          },
          {
            schema_version: 2,
            tools: stagedDocument.tools,
            mcp_tools: stagedDocument.mcp_tools,
            custom_tools: stagedDocument.custom_tools,
          },
        ];
        const expectedLinux = [
          ...expectedBase,
          { schema_version: 2, tools: stagedDocument.by_os.linux.tools },
        ];
        const expectedWindows = [
          ...expectedBase,
          { schema_version: 2, tools: currentDocument.by_os.windows.tools },
          {
            schema_version: 2,
            tools: stagedDocument.by_os.windows.tools,
            mcp_tools: stagedDocument.by_os.windows.mcp_tools,
          },
        ];
        const expectV2Response = async (response: Response, layers: unknown[]) => {
          const etag = expectPolicyResponseHeaders(response);
          const body = await response.json();
          expect(body).toMatchObject({
            schema_version: 2,
            organization_id: managed.id,
            managed: true,
          });
          expect(body.policy.agent_permissions.layers).toHaveLength(layers.length);
          expect(body.policy.agent_permissions.layers).toEqual(expect.arrayContaining(layers));
          return etag;
        };
        const linuxEtag = await expectV2Response(
          await client.getPolicy('linux', { encoding: 'br' }),
          expectedLinux
        );
        await expectV2Response(await client.getPolicy('windows'), expectedWindows);
        await expectPolicyRevalidation(client, linuxEtag);

        await button(page, 'Inspect member policy').click();
        const diagnostics = activeDrawer(page);
        await diagnostics.getByLabel('Member', { exact: true }).selectOption(member.id);
        await diagnostics.getByLabel('Execution OS', { exact: true }).selectOption('windows');
        const rendered = JSON.parse(
          (await diagnostics
            .getByRole('region', { name: 'Agent permissions' })
            .locator('pre')
            .textContent()) ?? ''
        );
        expect(rendered.layers).toHaveLength(expectedWindows.length);
        expect(rendered.layers).toEqual(expect.arrayContaining(expectedWindows));
        await closeDrawer(page);
      } finally {
        await client.context.close();
      }
    }
  );

  permissionPolicyTest(
    'keeps schema v1 editor and Model Access unchanged with the v2 switch off',
    { tag: '@permission-policy-write' },
    async ({ baseURL, page, permissionFixture }) => {
      permissionPolicyTest.skip(
        process.env.ORG_PERMISSION_POLICY_V2 === 'on',
        'Requires ORG_PERMISSION_POLICY_V2 to be off.'
      );
      permissionPolicyTest.setTimeout(90_000);
      const { admin, managed, group } = permissionFixture;
      await signInWithSessionCookie(
        page,
        baseURL,
        await permissionFixture.browserSessionCookie(admin.id),
        groupsPath(managed)
      );
      const groupBefore = await permissionFixture.readGroup(group.name);
      if (!groupBefore) throw new Error('Expected seeded group');

      await expect(button(page, 'Create policy')).toBeVisible();
      await button(page, `Edit ${group.name}`).click();
      await selectGroupPolicy(page, 'Agent permissions', 'Create agent permissions policy');
      await button(activeDrawer(page), 'Configure agent permissions policy').click();
      const editor = activeDrawer(page);
      await editor.getByLabel('Name', { exact: true }).fill('Schema v1 staged policy');
      await expect(editor.getByRole('searchbox', { name: 'Search rules' })).toBeVisible();
      await expect(editor.getByRole('region', { name: 'MCP tools' })).toHaveCount(0);
      await expect(editor.getByRole('region', { name: 'Custom tools' })).toHaveCount(0);
      await button(editor, 'Apply').click();
      await saveGroup(page);

      expect((await permissionFixture.readGroup(group.name))?.policies).toEqual(
        groupBefore.policies
      );
      const saved = (await permissionFixture.readNamedPolicies()).find(
        policy => policy.name === 'Schema v1 staged policy'
      );
      expect(saved).toMatchObject({
        schema_version: 1,
        document: defaultAgentPermissions,
        attachments: [{ type: 'group', groupId: group.id }],
      });
    }
  );

  permissionPolicyTest.describe('touch permission rules', () => {
    permissionPolicyTest(
      'reorders paths by touch and restores the order when the gesture is canceled',
      { tag: '@permission-policy-write' },
      async ({ browser, baseURL, permissionFixture }) => {
        permissionPolicyTest.setTimeout(90_000);
        const { admin, managed } = permissionFixture;
        const context = await browser.newContext({
          baseURL,
          viewport: { width: 375, height: 900 },
          hasTouch: true,
          isMobile: true,
        });
        try {
          const page = await context.newPage();
          const csrf = await context.request.get('/api/auth/csrf');
          expect(csrf.status()).toBe(200);
          const { csrfToken } = z.object({ csrfToken: z.string().min(1) }).parse(await csrf.json());
          const callbackPath = groupsPath(managed);
          const signIn = await context.request.post('/api/auth/callback/fake-login', {
            form: { csrfToken, email: admin.email, callbackUrl: callbackPath },
            maxRedirects: 0,
          });
          expect(signIn.status()).toBe(302);
          await page.goto(callbackPath);
          await expect(page).toHaveURL(url => url.pathname === callbackPath);
          const editor = await openPolicyCreator(page, 'agent_permissions');
          const markdown = { pattern: '*.md', action: 'deny' };
          const wildcard = { pattern: '*', action: 'ask' };
          const json = await openPolicyJson(editor);
          await json.fill(JSON.stringify({ tools: { edit: { rules: [wildcard, markdown] } } }));
          await editor.getByRole('tab', { name: 'Rules', exact: true }).click();
          await editor.getByRole('searchbox', { name: 'Search rules' }).fill('edit');
          const table = editor.getByRole('table', { name: 'edit rules' });
          const firstPath = table.getByRole('textbox', { name: 'Pattern 1 for edit' });
          const handle = button(table, 'Reorder pattern 2 for edit');
          const overlay = page.locator('[data-rule-drag-overlay]');
          await handle.scrollIntoViewIfNeeded();
          await expect(handle).toBeInViewport();
          await expect(handle).toHaveCSS('opacity', '1');
          const source = await handle.boundingBox();
          const destination = await firstPath.boundingBox();
          if (!source || !destination) throw new Error('Expected both touch targets to be visible');
          const x = source.x + source.width / 2;
          const startY = source.y + source.height / 2;
          const endY = destination.y + destination.height / 2;
          const session = await page.context().newCDPSession(page);
          const startDrag = async () => {
            await session.send('Input.dispatchTouchEvent', {
              type: 'touchStart',
              touchPoints: [{ x, y: startY }],
            });
            await session.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x, y: startY - 12 }],
            });
            await session.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x, y: endY }],
            });
            await expect(overlay).toContainText('*.md');
            await expect(firstPath).toHaveValue('*.md');
          };
          try {
            await startDrag();
            await session.send('Input.dispatchTouchEvent', {
              type: 'touchCancel',
              touchPoints: [],
            });
            await expect(overlay).toHaveCount(0);
            await expect(firstPath).toHaveValue('*');
            await startDrag();
            await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            await expect(overlay).toHaveCount(0);
            await expect(firstPath).toHaveValue('*.md');
            expect(
              JSON.parse(await (await openPolicyJson(editor)).inputValue()).tools.edit.rules
            ).toEqual([markdown, wildcard]);
          } finally {
            await session.detach();
          }
        } finally {
          await context.close();
        }
      }
    );
  });

  permissionPolicyTest(
    'pastes a Kilo configuration through the permissions import review',
    { tag: '@permission-policy-write' },
    async ({ baseURL, page, permissionFixture }) => {
      permissionPolicyTest.setTimeout(90_000);
      const { owner, managed } = permissionFixture;
      await signInWithSessionCookie(
        page,
        baseURL,
        await permissionFixture.browserSessionCookie(owner.id),
        groupsPath(managed)
      );
      const editor = await openPolicyCreator(page, 'agent_permissions');
      const json = await openPolicyJson(editor);
      const original = await json.inputValue();
      const importButton = button(editor, 'Import permissions');
      const dialog = page.getByRole('dialog', { name: 'Paste from clipboard' });
      const text = dialog.getByRole('textbox', { name: 'Kilo configuration' });
      const submit = button(dialog, 'Import');
      const openPaste = async () => {
        await importButton.click();
        await page.getByRole('button', { name: /^Paste from clipboard/ }).click();
        await expect(text).toBeFocused();
      };

      await openPaste();
      await expect(submit).toBeDisabled();
      await text.fill('{"permission":');
      await submit.click();
      await expect(dialog.getByRole('alert')).toHaveText(/Invalid JSON/);
      await expect(text).toHaveValue('{"permission":');
      await button(dialog, 'Cancel').click();
      await expect(importButton).toBeFocused();
      await expect(json).toHaveValue(original);
      await expect(button(editor, 'Add rules')).toHaveCount(0);

      await openPaste();
      await expect(text).toHaveValue('');
      await text.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(importButton).toBeFocused();

      await openPaste();
      await text.fill('{\n  // Pasted config\n  "permission": { "glob": "deny", },\n}');
      await submit.click();
      await expect(dialog).toBeHidden();
      await expect(json).toHaveValue(original);
      const reviewHeading = editor.getByRole('heading', { name: 'Import into All OS' });
      await expect(reviewHeading).toBeFocused();

      await openPaste();
      await button(dialog, 'Cancel').click();
      await expect(importButton).toBeFocused();
      await expect(reviewHeading).toBeVisible();

      const destination = editor.getByRole('combobox', { name: 'Import destination' });
      await destination.click();
      await page.getByRole('option', { name: 'Windows', exact: true }).click();
      await button(editor, 'Add rules').click();
      await expect(editor.getByRole('status')).toContainText('Imported into Windows');
      const originalDocument = JSON.parse(original);
      expect(JSON.parse(await json.inputValue())).toEqual({
        ...originalDocument,
        by_os: { ...originalDocument.by_os, windows: { tools: { glob: 'deny' } } },
      });
    }
  );

  permissionPolicyTest(
    'edits and imports Windows rules without persisting the draft automatically',
    { tag: '@permission-policy-write' },
    async ({ page, permissionFixture }, testInfo) => {
      permissionPolicyTest.setTimeout(180_000);
      const { owner, managed, group } = permissionFixture;
      const name = 'Windows tool rules';
      const readDocument = async () =>
        (await permissionFixture.readNamedPolicies()).find(policy => policy.name === name)
          ?.document;

      await signInAs(page, owner.email, groupsPath(managed));
      const editor = await openPolicyCreator(page, 'agent_permissions');
      const rulesTab = editor.getByRole('tab', { name: 'Rules', exact: true });
      const operatingSystem = editor.getByRole('combobox', {
        name: 'Operating system',
        exact: true,
      });
      const chooseOperatingSystem = async (os: 'All OS' | 'Windows') => {
        await operatingSystem.click();
        await page.getByRole('option', { name: os, exact: true }).click();
      };
      const tool = (key: string) => editor.getByRole('group', { name: `Tool ${key}`, exact: true });
      const defaultActions = ['Ask', 'Allow', 'Deny'] as const;
      const defaultAction = (
        key: string,
        action: (typeof defaultActions)[number],
        os?: 'Windows'
      ) => button(editor, `${action} default for ${key}${os ? ` (${os})` : ''}`);
      const expectDefaultUnset = async (key: string) => {
        for (const action of defaultActions) {
          await expect(defaultAction(key, action)).toHaveAttribute('aria-pressed', 'false');
        }
      };
      const editRules = tool('edit').getByRole('table', { name: 'edit rules', exact: true });
      const toolRules = editor.getByRole('table', { name: 'Tool permissions rules', exact: true });
      const defaultRow = (scope: Locator, label: string) =>
        scope.getByRole('row').filter({
          has: page.getByRole('rowheader', { name: label, exact: true }),
        });
      const rowOsPicker = (scope: Locator) =>
        scope.getByRole('button', { name: /^Operating system for / });
      const addPath = button(tool('edit'), 'Add path');
      const addCommand = button(tool('bash'), 'Add command');
      const resetEditDefault = button(tool('edit'), 'Reset default for edit');
      const askEditDefault = defaultAction('edit', 'Ask');
      const denyFirstPattern = button(editRules, 'Deny pattern 1 for edit');
      const editPatterns = editRules.getByRole('textbox');
      const editPattern = (number: number) =>
        editRules.getByRole('textbox', { name: `Pattern ${number} for edit`, exact: true });
      const firstPattern = editPattern(1);
      const secondPattern = editPattern(2);
      const thirdPattern = editPattern(3);
      const stageImport = async (contents: string) => {
        await button(editor, 'Import permissions').click();
        const [picker] = await Promise.all([
          page.waitForEvent('filechooser'),
          page.getByRole('button', { name: /^Upload file/ }).click(),
        ]);
        await picker.setFiles({
          name: 'kilo.jsonc',
          mimeType: 'application/json',
          buffer: Buffer.from(contents),
        });
        const reviewHeading = editor.getByRole('heading', { name: /^Import into / });
        await expect(reviewHeading).toBeFocused();
        const destination = editor.getByRole('combobox', {
          name: 'Import destination',
          exact: true,
        });
        await destination.click();
        await page.getByRole('option', { name: 'Windows', exact: true }).click();
        await expect(destination).toHaveText('Windows');
      };

      await expect(rulesTab).toHaveAttribute('aria-selected', 'true');
      const search = editor.getByRole('searchbox', { name: 'Search rules', exact: true });
      await expect(search).toBeVisible();
      await expect(operatingSystem).toBeVisible();
      for (const label of ['Search rules', 'Operating system']) {
        await expect(editor.getByText(label, { exact: true })).toHaveCSS('width', '1px');
      }
      const toolbar = rulesTab.locator('../..');
      await expect(toolbar).toHaveCSS('border-bottom-width', '1px');
      await expect(addPath).toHaveCSS('border-top-width', '1px');
      await expect(addCommand).toHaveCSS('border-top-width', '1px');
      await expect(tool('external_directory')).toHaveCSS('border-top-width', '0px');
      await expect(tool('external_directory')).toHaveCSS('border-bottom-width', '0px');
      await expect(operatingSystem).toHaveText('All OS');
      await expect(operatingSystem.locator('svg.lucide-monitor')).toBeVisible();
      await expect(
        tool('external_directory').getByRole('heading', { name: 'External Directory' })
      ).toBeVisible();
      await expect(
        tool('external_directory').getByText('Access files outside the current workspace.')
      ).toBeVisible();
      await expectDefaultUnset('Bash');
      await expect(defaultAction('Bash', 'Allow')).toBeDisabled();
      await expect(addCommand).toBeVisible();
      await expect(
        toolRules.getByRole('rowheader', { name: /^Todoread \/ Todowrite/ })
      ).toBeVisible();
      const webfetch = toolRules.getByRole('row').filter({
        has: page.getByText('Webfetch', { exact: true }),
      });
      await expect(webfetch.getByText('Webfetch', { exact: true })).toBeVisible();
      await expect(webfetch.getByText('Retrieve content from a URL.')).toBeVisible();
      await expect(rowOsPicker(webfetch)).toHaveCount(0);
      await expect(button(editor, 'Add tool')).toHaveCount(0);
      await expect(editor.getByRole('table', { name: /unrestricted mode/i })).toHaveCount(0);
      await expect(editor.getByRole('switch', { name: 'Unrestricted mode' })).not.toBeChecked();
      const editDefaultRow = defaultRow(editRules, 'All paths (*)');
      await expect(editDefaultRow).toBeVisible();
      await expect(editDefaultRow.getByRole('rowheader')).toHaveAttribute('colspan', '2');
      await expect(rowOsPicker(editDefaultRow)).toHaveCount(0);
      await expect(editRules.getByRole('columnheader')).toHaveCount(0);
      await editor.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
      await expectDefaultUnset('edit');
      await expect(resetEditDefault).toBeDisabled();
      await resetEditDefault.hover();
      await expect(page.getByRole('tooltip', { name: 'No default to reset' })).toBeVisible();
      await askEditDefault.focus();
      await expect(page.getByRole('tooltip', { name: 'Ask', exact: true })).toBeVisible();
      await askEditDefault.click();
      await expect(askEditDefault).toHaveAttribute('aria-pressed', 'true');
      await expect(resetEditDefault).toBeEnabled();
      await addPath.click();
      await expect(firstPattern).toBeFocused();
      const blankRuleJson = await openPolicyJson(editor);
      expect(JSON.parse(await blankRuleJson.inputValue()).tools.edit.rules[0].pattern).toBe('');
      await rulesTab.click();
      await expect(firstPattern).toHaveValue('');
      await button(editor, 'Create policy').click();
      await expect(editor.getByRole('alert')).toContainText('document.tools.edit.rules.0.pattern');
      expect(await readDocument()).toBeUndefined();
      await firstPattern.fill('*.md');
      await firstPattern.press('Enter');
      await expect(firstPattern).not.toBeFocused();
      await expect(firstPattern).toHaveValue('*.md');
      await expect(
        button(editRules, 'Operating system for pattern 1 for edit: All OS')
      ).toBeVisible();
      await expect(
        editRules
          .getByRole('row')
          .filter({ has: page.getByRole('textbox') })
          .getByRole('cell')
      ).toHaveCount(4);
      await denyFirstPattern.click();
      await expect(denyFirstPattern).toHaveAttribute('aria-pressed', 'true');

      await resetEditDefault.click();
      await expectDefaultUnset('edit');
      await expect(resetEditDefault).toBeDisabled();
      await expect(firstPattern).toHaveValue('*.md');
      await expect(denyFirstPattern).toHaveAttribute('aria-pressed', 'true');
      await askEditDefault.click();
      await expect(askEditDefault).toHaveAttribute('aria-pressed', 'true');

      await addPath.click();
      await secondPattern.fill('*.tmp');
      await secondPattern.press('Enter');
      const patternRow = (index: number) =>
        editRules.getByRole('row').filter({
          has: page.getByRole('textbox', { name: `Pattern ${index} for edit`, exact: true }),
        });
      await expect(webfetch).toHaveCSS(
        'height',
        await patternRow(1).evaluate(row => getComputedStyle(row).height)
      );
      const secondHandle = button(editRules, 'Reorder pattern 2 for edit');
      await search.hover();
      await expect(secondHandle).toHaveCSS('opacity', '0');
      await secondPattern.hover();
      await expect(secondHandle).toHaveCSS('opacity', '1');
      const [handleBox, tableBox] = await Promise.all([
        secondHandle.boundingBox(),
        editRules.boundingBox(),
      ]);
      expect(handleBox && tableBox && handleBox.x + handleBox.width <= tableBox.x).toBe(true);
      const osCell = patternRow(2).getByRole('cell').nth(1);
      await expect(editRules).toHaveCSS('border-collapse', 'separate');
      await expect(osCell).toHaveCSS('border-left-width', '1px');
      const dragOverlay = page.locator('[data-rule-drag-overlay]');
      const dragSecondPathUp = async () => {
        await secondHandle.hover();
        await expect(secondHandle).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(secondHandle).not.toHaveAttribute('aria-describedby', /.+/);
        const source = await secondHandle.boundingBox();
        const destination = await patternRow(1).boundingBox();
        if (!source || !destination) throw new Error('Expected both rule rows to be visible');
        const x = source.x + source.width / 2;
        await page.mouse.move(x, source.y + source.height / 2);
        await page.mouse.down();
        await page.mouse.move(x, destination.y + destination.height / 2, { steps: 8 });
        await expect(dragOverlay).toBeVisible();
        await expect(dragOverlay).toContainText('*.tmp');
        await expect(dragOverlay).toHaveCSS('pointer-events', 'none');
        await expect(patternRow(1)).toHaveCSS('opacity', '0');
        await expect(secondHandle).toBeFocused();
        await expect(secondHandle).not.toHaveCSS('box-shadow', /\b[1-9]\d*px\b/);
        await expect(firstPattern).toHaveValue('*.tmp');
        await expect(secondPattern).toHaveValue('*.md');
      };
      await dragSecondPathUp();
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await expect(dragOverlay).toHaveCount(0);
      await expect(firstPattern).toHaveValue('*.md');
      await expect(secondPattern).toHaveValue('*.tmp');

      await dragSecondPathUp();
      await page.mouse.up();
      await expect(dragOverlay).toHaveCount(0);
      await expect(firstPattern).toHaveValue('*.tmp');
      await expect(secondPattern).toHaveValue('*.md');
      await expect(button(editRules, 'Reorder pattern 1 for edit')).toBeFocused();
      await expect(button(editRules, 'Deny pattern 2 for edit')).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      const reorderedJson = await openPolicyJson(editor);
      expect(JSON.parse(await reorderedJson.inputValue()).tools.edit.rules).toEqual([
        { pattern: '*.tmp', action: 'ask' },
        { pattern: '*.md', action: 'deny' },
      ]);
      await rulesTab.click();
      await button(editRules, 'Reorder pattern 1 for edit').press('ArrowDown');
      await expect(firstPattern).toHaveValue('*.md');
      await expect(secondPattern).toHaveValue('*.tmp');

      await addPath.click();
      await thirdPattern.fill('*.bak');
      const movedRow = await secondPattern.evaluateHandle(input => input.closest('tr'));
      const commonPatternOs = button(editRules, 'Operating system for pattern 2 for edit: All OS');
      await expect(commonPatternOs.locator('svg.lucide-monitor')).toBeVisible();
      await commonPatternOs.hover();
      await expect(
        page.getByRole('tooltip', { name: 'Change operating system (All OS)' })
      ).toBeVisible();
      await commonPatternOs.click();
      await page.getByRole('menuitemradio', { name: 'macOS', exact: true }).click();
      await expect(operatingSystem).toHaveText('All OS');
      await expect(commonPatternOs).toHaveCount(0);
      await expect(
        button(editRules, 'Operating system for pattern 2 for edit: macOS').locator(
          'svg.lucide-apple'
        )
      ).toBeVisible();
      await expect(firstPattern).toHaveValue('*.md');
      await expect(secondPattern).toHaveValue('*.tmp');
      await expect(thirdPattern).toHaveValue('*.bak');
      expect(
        await secondPattern.evaluate((input, row) => input.closest('tr') === row, movedRow)
      ).toBe(true);
      await movedRow.dispose();
      await button(editRules, 'Reorder pattern 1 for edit').dragTo(patternRow(2));
      await expect(firstPattern).toHaveValue('*.md');
      await expect(secondPattern).toHaveValue('*.tmp');
      await expect(thirdPattern).toHaveValue('*.bak');
      await expect(button(editRules, 'Ask pattern 2 for edit')).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      const interleaved = await openPolicyJson(editor);
      const interleavedDocument = JSON.parse(await interleaved.inputValue());
      interleavedDocument.tools.edit.rules[0].action = 'allow';
      await interleaved.fill(JSON.stringify(interleavedDocument));
      await rulesTab.click();
      await expect(firstPattern).toHaveValue('*.md');
      await expect(secondPattern).toHaveValue('*.tmp');
      await expect(thirdPattern).toHaveValue('*.bak');
      await button(editRules, 'Operating system for pattern 2 for edit: macOS').click();
      await page.getByRole('menuitemradio', { name: 'All OS', exact: true }).click();
      const restored = await openPolicyJson(editor);
      expect(JSON.parse(await restored.inputValue()).tools.edit.rules).toEqual([
        { pattern: '*.md', action: 'allow' },
        { pattern: '*.tmp', action: 'ask' },
        { pattern: '*.bak', action: 'ask' },
      ]);
      await rulesTab.click();
      await stageImport('{"permission":{"webfetch":"ask"}}');
      await button(editor, 'Add rules').click();
      await expect(firstPattern).toHaveValue('*.md');
      await expect(secondPattern).toHaveValue('*.tmp');
      await expect(thirdPattern).toHaveValue('*.bak');

      await button(editRules, 'Delete pattern 3 for edit').click();
      await expect(thirdPattern).toHaveCount(0);
      await expect(firstPattern).toHaveValue('*.md');
      await expect(secondPattern).toHaveValue('*.tmp');
      await expect(button(editRules, 'Allow pattern 1 for edit')).toHaveAttribute(
        'aria-pressed',
        'true'
      );

      const bash = tool('bash');
      await addCommand.click();
      await bash.getByRole('textbox').fill('git status');
      const withTemporaryCommand = await openPolicyJson(editor);
      await stageImport('{"permission":{"glob":"deny"}}');
      await button(editor, 'Add rules').click();
      const withImportedRule = JSON.parse(await withTemporaryCommand.inputValue());
      expect(withImportedRule.by_os.windows.tools.glob).toBe('deny');
      withImportedRule.tools.glob = 'ask';
      withImportedRule.shell.bash.rules[0].pattern = 'git diff';
      await withTemporaryCommand.fill(JSON.stringify(withImportedRule));
      await rulesTab.click();
      await expect(bash.getByRole('textbox')).toHaveValue('git diff');
      await button(bash, 'Delete pattern 1 for bash').click();
      const afterRemovingFirstCommand = await openPolicyJson(editor);
      expect(JSON.parse(await afterRemovingFirstCommand.inputValue()).shell).toBeUndefined();
      await afterRemovingFirstCommand.fill(
        JSON.stringify({
          tools: { edit: { rules: [{ pattern: '*.md', action: 'deny' }], fallback: 'ask' } },
          by_os: {
            ...defaultAgentPermissions.by_os,
            macos: { tools: { edit: { rules: [{ pattern: '*.tmp', action: 'ask' }] } } },
          },
        })
      );
      await rulesTab.click();
      const denyBashDefault = defaultAction('Bash', 'Deny');
      await denyBashDefault.click();
      await expect(denyBashDefault).toHaveAttribute('aria-pressed', 'true');
      await addCommand.click();
      const firstCommand = page.getByRole('textbox', { name: 'Pattern 1 for bash', exact: true });
      const secondCommand = page.getByRole('textbox', { name: 'Pattern 2 for bash', exact: true });
      await firstCommand.fill('git status*');
      await addCommand.click();
      await secondCommand.fill('git diff*');
      await button(bash, 'Reorder pattern 2 for bash').dragTo(
        bash.getByRole('row').filter({ has: firstCommand })
      );
      await expect(firstCommand).toHaveValue('git diff*');
      await expect(secondCommand).toHaveValue('git status*');
      await button(bash, 'Reorder pattern 1 for bash').press('ArrowDown');
      await expect(firstCommand).toHaveValue('git status*');
      await expect(secondCommand).toHaveValue('git diff*');
      await button(bash, 'Operating system for pattern 2 for bash: All OS').click();
      await page.getByRole('menuitemradio', { name: 'Linux', exact: true }).click();
      await expect(button(bash, 'Operating system for pattern 2 for bash: Linux')).toBeVisible();
      await expect(bash.getByRole('rowheader')).toHaveText('All commands (*)');
      const patternFont = await firstPattern.evaluate(input => getComputedStyle(input).fontFamily);
      await expect(editDefaultRow.getByRole('rowheader')).toHaveCSS('font-family', patternFont);
      await expect(bash.getByRole('rowheader')).toHaveCSS('font-family', patternFont);
      await expect(rowOsPicker(defaultRow(bash, 'All commands (*)'))).toHaveCount(0);
      for (const action of ['Ask', 'Allow', 'Deny']) {
        await expect(button(bash, `${action} pattern 2 for bash`)).toBeEnabled();
      }
      await button(bash, 'Allow pattern 2 for bash').click();

      await rulesTab.scrollIntoViewIfNeeded();
      await capture(page, testInfo, 'permissions-editor-rules');

      const json = await openPolicyJson(editor);
      const jsonHelp = editor.getByText('Use strict JSON.', { exact: false });
      const createPolicy = button(editor, 'Create policy');
      await expect
        .poll(
          async () => {
            const [field, help, submit] = await Promise.all([
              json.boundingBox(),
              jsonHelp.boundingBox(),
              createPolicy.boundingBox(),
            ]);
            if (!field || !help || !submit) return false;
            const helpGap = help.y - (field.y + field.height);
            const footerGap = submit.y - (help.y + help.height);
            return helpGap >= 0 && helpGap < 12 && footerGap >= 0 && footerGap < 48;
          },
          { message: 'Raw JSON fills the drawer up to the help text and footer' }
        )
        .toBe(true);
      expect(JSON.parse(await json.inputValue())).toEqual({
        tools: {
          edit: { fallback: 'ask', rules: [{ pattern: '*.md', action: 'deny' }] },
        },
        shell: {
          bash: { fallback: 'deny', rules: [{ pattern: 'git status*', action: 'ask' }] },
        },
        by_os: {
          ...defaultAgentPermissions.by_os,
          linux: {
            tools: {},
            shell: {
              bash: { fallback: 'deny', rules: [{ pattern: 'git diff*', action: 'allow' }] },
            },
          },
          macos: { tools: { edit: { rules: [{ pattern: '*.tmp', action: 'ask' }] } } },
        },
      });
      await capture(page, testInfo, 'permissions-editor-raw-json');
      const invalidJson = '{"tools":{"edit":"ask",}}';
      await json.fill(invalidJson);
      await rulesTab.click();
      await expect(editor.getByRole('alert')).toHaveText(/Invalid JSON near offset \d+\./);
      await expect(editor.getByRole('tab', { name: 'Raw JSON', exact: true })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await expect(json).toHaveValue(invalidJson);
      await stageImport('{"permission":{"glob":"allow"}}');
      await button(editor, 'Add rules').click();
      await expect(
        editor.getByText('Fix the current policy in Raw JSON before importing.')
      ).toBeVisible();
      await expect(json).toHaveValue(invalidJson);
      await button(editor, 'Cancel import').click();

      const windowsTools = {
        edit: {
          fallback: 'ask',
          rules: [
            { pattern: '*.txt', action: 'deny' },
            { pattern: '*.md', action: 'ask' },
          ],
        },
        websearch: 'deny',
      };
      const rawDocument = {
        unrestricted_mode: 'deny',
        tools: { read: 'ask', 'existing-custom-tool': 'allow' },
        by_os: { linux: { tools: { edit: 'ask' } }, windows: { tools: windowsTools } },
      };
      await json.fill(
        JSON.stringify({
          ...rawDocument,
          tools: {
            ...rawDocument.tools,
            edit: { rules: [{ pattern: '*.common', action: 'ask' }] },
          },
          by_os: {
            ...rawDocument.by_os,
            linux: {
              tools: { edit: { fallback: 'ask', rules: [{ pattern: '*.linux', action: 'deny' }] } },
            },
          },
        })
      );
      await rulesTab.click();
      await expect(operatingSystem).toHaveText('All OS');
      await chooseOperatingSystem('Windows');
      await expect(operatingSystem).toHaveText('Windows');
      await expect(operatingSystem.locator('svg.lucide-grid-2x2')).toBeVisible();
      await expect(addPath).toBeHidden();
      await expect(addCommand).toBeHidden();
      await expect(editPatterns).toHaveCount(2);
      await expect(firstPattern).toHaveValue('*.txt');
      await expect(secondPattern).toHaveValue('*.md');
      const windowsEditDefaultRow = defaultRow(editRules, 'All paths (*) (Windows)');
      await expect(editDefaultRow).toBeVisible();
      await expect(windowsEditDefaultRow).toBeVisible();
      await expect(rowOsPicker(windowsEditDefaultRow)).toHaveCount(0);
      await expect(defaultAction('edit', 'Ask', 'Windows')).toHaveAttribute('aria-pressed', 'true');
      await expect(
        toolRules.getByRole('rowheader', { name: /^Websearch \(Windows\)/ })
      ).toBeVisible();
      await expect(rowOsPicker(toolRules)).toHaveCount(0);
      await expect(defaultAction('websearch', 'Deny', 'Windows')).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      await expectDefaultUnset('websearch');
      await expect(defaultAction('read', 'Ask')).toHaveAttribute('aria-pressed', 'true');
      await search.fill('*.MD');
      await expect(firstPattern).toHaveCount(0);
      await expect(secondPattern).toHaveValue('*.md');
      await expect(toolRules).toHaveCount(0);
      await search.clear();
      await expect(firstPattern).toHaveValue('*.txt');
      await expect(secondPattern).toHaveValue('*.md');

      await chooseOperatingSystem('All OS');
      await expect
        .poll(() =>
          editPatterns.evaluateAll(inputs =>
            inputs.flatMap(input => (input instanceof HTMLInputElement ? [input.value] : [])).sort()
          )
        )
        .toEqual(['*.common', '*.linux', '*.md', '*.txt']);
      await (await openPolicyJson(editor)).fill(JSON.stringify(rawDocument));
      await rulesTab.click();
      const unrestricted = editor.getByRole('switch', { name: 'Unrestricted mode' });
      await expect(unrestricted).not.toBeChecked();
      await unrestricted.click();
      await expect(unrestricted).toBeChecked();
      const toggledJson = await openPolicyJson(editor);
      expect(JSON.parse(await toggledJson.inputValue()).unrestricted_mode).toBe('allow');
      await rulesTab.click();
      await unrestricted.click();
      await expect(unrestricted).not.toBeChecked();
      await expect(editor.getByText('existing-custom-tool', { exact: true })).toHaveCount(0);

      await stageImport(
        '{\n  // A non-conflicting tool rule\n  "permission": { "glob": "ask", },\n}'
      );
      await capture(page, testInfo, 'permissions-editor-import');
      await expect(defaultAction('glob', 'Ask', 'Windows')).toHaveCount(0);
      await button(editor, 'Add rules').click();
      await expect(operatingSystem).toHaveText('All OS');
      await chooseOperatingSystem('Windows');
      await expect(defaultAction('glob', 'Ask', 'Windows')).toHaveAttribute('aria-pressed', 'true');
      await expectDefaultUnset('glob');
      await expect(firstPattern).toHaveValue('*.txt');
      expect(await readDocument()).toBeUndefined();
      await button(editor, 'Create policy').click();
      await expect(editor).toHaveCount(0);
      await expect(policyRow(page, name)).toBeVisible();
      const addedDocument = {
        ...rawDocument,
        by_os: { ...rawDocument.by_os, windows: { tools: { ...windowsTools, glob: 'ask' } } },
      };
      expect(await readDocument()).toEqual(addedDocument);

      await button(page, `Edit ${group.name}`).click();
      await selectGroupPolicy(page, 'Agent permissions', name);
      await button(editor, 'Configure agent permissions policy').click();
      await stageImport('{"permission":{"edit":"allow","grep":"deny"}}');
      await button(editor, 'Add rules').click();
      await expect(editor.getByRole('alert')).toContainText('Rules already exist for edit');
      await expect(operatingSystem).toHaveText('All OS');
      await chooseOperatingSystem('Windows');
      await expect(firstPattern).toHaveValue('*.txt');
      await expect(defaultAction('grep', 'Deny', 'Windows')).toHaveCount(0);

      await button(editor, 'Replace rules').click();
      await expect(defaultAction('grep', 'Deny', 'Windows')).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      await expect(defaultAction('glob', 'Ask', 'Windows')).toHaveCount(0);
      const replacementJson = await openPolicyJson(editor);
      const replacedDocument = {
        ...rawDocument,
        by_os: { ...rawDocument.by_os, windows: { tools: { edit: 'allow', grep: 'deny' } } },
      };
      expect(JSON.parse(await replacementJson.inputValue())).toEqual(replacedDocument);
      expect(await readDocument()).toEqual(addedDocument);
      await button(editor, 'Apply').click();
      await expect(editor.getByRole('heading', { name: 'Group details' })).toBeVisible();
      expect(await readDocument()).toEqual(addedDocument);
      await saveGroup(page);
      expect(await readDocument()).toEqual(replacedDocument);
    }
  );

  permissionPolicyTest(
    'keeps member and policy drafts in memory until the group is saved',
    { tag: '@permission-policy-write' },
    async ({ browser, page, permissionFixture }) => {
      permissionPolicyTest.setTimeout(180_000);
      const { admin, billingManager, member, managed, model } = permissionFixture;
      const lockCheckbox = (scope: Locator) =>
        scope.getByRole('checkbox', {
          name: 'Block other organizations and personal profiles',
          exact: true,
        });
      const readClientConfiguration = async () =>
        (await permissionFixture.readNamedPolicies()).find(
          policy => policy.name === 'Client configuration'
        );

      await signInAs(page, admin.email, groupsPath(managed));
      await expect(
        page.getByRole('link', { name: 'Groups / Policies', exact: true })
      ).toBeVisible();

      await createNamedPolicy(page, 'Agent permissions', 'agent_permissions', browserDocument);
      let drawer = await openPolicyCreator(page, 'agent_permissions');
      await expect(drawer.getByLabel('Name', { exact: true })).toHaveValue('Agent permissions 2');
      await expect(await openPolicyJson(drawer)).toHaveValue(
        JSON.stringify(defaultAgentPermissions, null, 2)
      );
      await button(drawer, 'Cancel').click();
      await expect(drawer).toHaveCount(0);

      await createNamedPolicy(page, 'Client configuration', 'client_configuration', {
        disable_auto_approve: true,
        disable_telemetry: true,
      });
      await expect(
        policyRow(page, 'Agent permissions').locator('svg.lucide-shield-check')
      ).toBeVisible();
      await expect(
        policyRow(page, 'Client configuration').locator('svg.lucide-monitor')
      ).toBeVisible();
      await button(page, 'Edit Client configuration').click();
      drawer = activeDrawer(page);
      await expect(drawer.getByRole('checkbox', { name: /^Disable auto-approve/ })).toBeChecked();
      await expect(drawer.getByRole('checkbox', { name: /^Disable telemetry/ })).toBeChecked();
      await expect(drawer.getByRole('checkbox', { name: /^Hide session costs/ })).not.toBeChecked();
      await expect(
        drawer.getByRole('checkbox', { name: /^Disable client BYOK/ })
      ).not.toBeChecked();
      await expect(lockCheckbox(drawer)).not.toBeChecked();
      await expect(drawer.getByText(/usage and diagnostic telemetry/)).toBeVisible();
      await expect(
        drawer.getByText(/cannot loosen the enforced permission settings/)
      ).toBeVisible();
      await drawer.getByRole('checkbox', { name: /^Hide session costs/ }).check();
      await lockCheckbox(drawer).check();
      await button(drawer, 'Cancel').click();
      await expect(drawer).toHaveCount(0);
      const unchanged = await readClientConfiguration();
      expect(unchanged?.document).toEqual({ disable_auto_approve: true, disable_telemetry: true });
      expect(unchanged?.restrict_to_organization).toBe(false);
      await button(page, 'Edit Client configuration').click();
      await drawer.getByRole('checkbox', { name: /^Hide session costs/ }).check();
      await drawer.getByRole('checkbox', { name: /^Disable client BYOK/ }).check();
      await lockCheckbox(drawer).check();
      await saveGroup(page);
      const updated = await readClientConfiguration();
      expect(updated?.document).toEqual({ disable_auto_approve: true, ...privacyDocument });
      expect(updated?.restrict_to_organization).toBe(true);
      await button(page, 'Edit Client configuration').click();
      await expect(lockCheckbox(drawer)).toBeChecked();
      await lockCheckbox(drawer).uncheck();
      await saveGroup(page);
      expect((await readClientConfiguration())?.restrict_to_organization).toBe(false);

      const groupName = 'Draft and save group';
      const revision = await permissionFixture.readRevision();
      await button(page, 'Create group').click();
      const groupDrawer = activeDrawer(page);
      const name = groupDrawer.getByLabel('Name', { exact: true });
      await expect(name).toBeEmpty();
      await expect(name).toBeFocused();
      await selectGroupPolicy(page, 'Model access', 'Specific models and providers');
      await button(groupDrawer, 'Configure (0 models enabled)').click();
      const configure = activeDrawer(page);
      await expect(
        configure.getByRole('heading', { name: 'Configure model access' })
      ).toBeVisible();
      await expect(configure.getByRole('combobox', { name: 'Access mode' })).toHaveCount(0);
      await configure.getByRole('checkbox', { name: new RegExp(model.name) }).check();
      await button(configure, 'Close drawer').click();
      await button(groupDrawer, 'Configure (0 models enabled)').click();
      await expect(
        configure.getByRole('checkbox', { name: new RegExp(model.name) })
      ).not.toBeChecked();
      await configure.getByRole('checkbox', { name: new RegExp(model.name) }).check();
      await button(configure, 'Apply').click();
      await expect(button(groupDrawer, 'Configure (1 model enabled)')).toBeVisible();

      await name.fill(groupName);
      await groupDrawer.getByRole('textbox', { name: 'Search members' }).fill(member.email);
      await groupDrawer.getByRole('checkbox', { name: 'Select all matches' }).check();
      await expect(groupDrawer.getByText('1 selected', { exact: true })).toBeVisible();
      for (const label of ['Agent permissions', 'Client configuration']) {
        const configurePolicy = button(groupDrawer, `Configure ${label.toLowerCase()} policy`);
        await expect(configurePolicy).toHaveCount(0);
        await groupDrawer.getByRole('combobox', { name: label, exact: true }).click();
        const menu = page.getByRole('listbox');
        await expect(
          menu.locator('[data-slot="select-item"], [data-slot="select-separator"]')
        ).toHaveText(['Use defaults', `Create ${label.toLowerCase()} policy`, '', label]);
        await menu.getByRole('option', { name: label, exact: true }).click();
        await expect(configurePolicy).toBeVisible();
      }
      expect(await permissionFixture.readGroup(groupName)).toBeNull();
      expect(await permissionFixture.readRevision()).toBe(revision);
      await expectPolicyAttachments(permissionFixture, 'Agent permissions', []);
      await saveGroup(page, 'Create group');

      const saved = await permissionFixture.readGroup(groupName);
      expect(saved).toMatchObject({
        memberIds: [member.id],
        policies: [
          { type: 'model_access', data: { mode: 'selected', model_allow_list: [model.slug] } },
        ],
      });
      if (!saved) throw new Error('Group was not created');
      expect(await permissionFixture.readRevision()).toBe(revision + 1);
      await expectPolicyAttachments(permissionFixture, 'Agent permissions', [
        { type: 'group', groupId: saved.id },
      ]);
      await expectPolicyAttachments(permissionFixture, 'Client configuration', [
        { type: 'group', groupId: saved.id },
      ]);
      const modelBadge = button(page, 'Model access policy: 1 model');
      await expect(modelBadge).toBeVisible();
      const readOnlyPage = await browser.newPage();
      try {
        await signInAs(readOnlyPage, billingManager.email, groupsPath(managed));
        await expect(button(readOnlyPage, `Edit ${groupName}`)).toBeDisabled();
        await expect(button(readOnlyPage, 'Model access policy: 1 model')).toBeDisabled();
        await expect(
          button(readOnlyPage, 'Agent permissions policy: Agent permissions')
        ).toBeDisabled();
      } finally {
        await readOnlyPage.close();
      }
      await modelBadge.click();
      await expect(button(groupDrawer, 'Configure (1 model enabled)')).toBeVisible();
      await selectGroupPolicy(page, 'Model access', 'Use defaults');
      await selectGroupPolicy(page, 'Agent permissions', 'Use defaults');
      await expect(button(groupDrawer, 'Configure agent permissions policy')).toHaveCount(0);
      await closeDrawer(page);
      expect(await permissionFixture.readGroup(groupName)).toEqual(saved);
      expect(await permissionFixture.readRevision()).toBe(revision + 1);
      await expectPolicyAttachments(permissionFixture, 'Agent permissions', [
        { type: 'group', groupId: saved.id },
      ]);

      await button(page, `Edit ${groupName}`).click();
      await selectGroupPolicy(page, 'Model access', 'No model access');
      await saveGroup(page);
      await expect(button(page, 'Model access policy: No model access')).toBeVisible();
      await button(page, `Edit ${groupName}`).click();
      await selectGroupPolicy(page, 'Model access', 'Use defaults');
      await selectGroupPolicy(page, 'Agent permissions', 'Use defaults');
      await saveGroup(page);
      expect(await permissionFixture.readGroup(groupName)).toMatchObject({ policies: [] });
      await expectPolicyAttachments(permissionFixture, 'Agent permissions', []);
      await expectPolicyAttachments(permissionFixture, 'Client configuration', [
        { type: 'group', groupId: saved.id },
      ]);

      const viewport = { width: 1440, height: 900 };
      await page.setViewportSize(viewport);
      const beforeDraft = await permissionFixture.readNamedPolicies();
      const beforeDraftRevision = await permissionFixture.readRevision();
      await button(page, `Edit ${groupName}`).click();
      await selectGroupPolicy(page, 'Agent permissions', 'Create agent permissions policy');
      await button(groupDrawer, 'Configure agent permissions policy').click();
      await (await openPolicyJson(activeDrawer(page))).fill(JSON.stringify(browserDocument));
      await button(activeDrawer(page), 'Apply').click();
      await closeDrawer(page);
      expect(await permissionFixture.readNamedPolicies()).toEqual(beforeDraft);
      expect(await permissionFixture.readRevision()).toBe(beforeDraftRevision);

      await button(page, `Edit ${groupName}`).click();
      for (const label of ['Agent permissions', 'Client configuration']) {
        const generatedName = `${label} 2`;
        await selectGroupPolicy(page, label, `Create ${label.toLowerCase()} policy`);
        await expect(groupDrawer.getByRole('combobox', { name: label, exact: true })).toHaveText(
          generatedName
        );
        await button(groupDrawer, `Configure ${label.toLowerCase()} policy`).click();
        const editor = activeDrawer(page);
        await expect(editor.getByRole('heading', { name: 'Edit policy' })).toBeVisible();
        await expect(editor.getByLabel('Name', { exact: true })).toHaveValue(generatedName);
        if (label === 'Agent permissions') {
          const json = await openPolicyJson(editor);
          expect(JSON.parse(await json.inputValue())).toEqual(defaultAgentPermissions);
        }
        await editor.getByLabel('Name', { exact: true }).fill('Discard this name');
        await button(editor, 'Cancel').click();
        await button(groupDrawer, `Configure ${label.toLowerCase()} policy`).click();
        await expect(editor.getByLabel('Name', { exact: true })).toHaveValue(generatedName);
        if (label === 'Agent permissions') {
          await (await openPolicyJson(editor)).fill(JSON.stringify(browserDocument));
        } else {
          await editor.getByRole('checkbox', { name: /^Disable telemetry/ }).check();
          await lockCheckbox(editor).check();
          await editor.getByLabel('Name', { exact: true }).fill('Client configuration');
        }
        await button(editor, 'Apply').click();
        expect(await permissionFixture.readNamedPolicies()).toEqual(beforeDraft);
        if (label === 'Agent permissions') {
          await button(groupDrawer, 'Configure agent permissions policy').click();
          const json = await openPolicyJson(editor);
          await expect(json).toHaveValue(/browser_open/);
          await json.fill(JSON.stringify(unlinkedDocument));
          await page.keyboard.press('Escape');
          await expect(groupDrawer.getByRole('heading', { name: 'Group details' })).toBeVisible();
        }
      }
      await button(groupDrawer, 'Save changes').click();
      const toast = page
        .locator('[data-sonner-toast]')
        .filter({ hasText: 'A named policy already uses this name.' });
      await expect
        .poll(async () => {
          const [drawer, notice] = await Promise.all([
            groupDrawer.boundingBox(),
            toast.boundingBox(),
          ]);
          if (!drawer || !notice) return null;
          return {
            right: Math.round(drawer.x - notice.x - notice.width),
            bottom: Math.round(viewport.height - notice.y - notice.height),
          };
        })
        .toEqual({ right: 24, bottom: 24 });
      await page.setViewportSize({ ...viewport, width: 1024 });
      await expect(page.locator('[data-sonner-toaster]').filter({ has: toast })).toHaveCSS(
        'right',
        '24px'
      );
      await page.setViewportSize(viewport);
      expect(await permissionFixture.readNamedPolicies()).toEqual(beforeDraft);
      expect(await permissionFixture.readRevision()).toBe(beforeDraftRevision);

      await button(groupDrawer, 'Configure client configuration policy').click();
      const config = activeDrawer(page);
      await expect(config.getByRole('checkbox', { name: /^Disable telemetry/ })).toBeChecked();
      await expect(lockCheckbox(config)).toBeChecked();
      await config.getByLabel('Name', { exact: true }).fill('Client configuration 2');
      await button(config, 'Apply').click();
      await saveGroup(page);
      const savedPolicies = await permissionFixture.readNamedPolicies();
      for (const [name, document, restrictToOrganization] of [
        ['Agent permissions 2', browserDocument, false],
        ['Client configuration 2', telemetryDocument, true],
      ] as const) {
        await expectPolicyAttachments(permissionFixture, name, [
          { type: 'group', groupId: saved.id },
        ]);
        const policy = savedPolicies.find(policy => policy.name === name);
        expect(policy?.document).toEqual(document);
        expect(policy?.restrict_to_organization).toBe(restrictToOrganization);
      }
      expect(await permissionFixture.readRevision()).toBe(beforeDraftRevision + 1);

      const delayedCreate = /\/api\/trpc\/organizations\.groups\.create(?:\?|$)/;
      const releaseResponse = Promise.withResolvers<void>();
      const createdNotice = page
        .locator('[data-sonner-toast]')
        .filter({ hasText: 'Group created' });
      await expect(createdNotice).toHaveCount(0);
      await page.route(delayedCreate, async route => {
        await releaseResponse.promise;
        await route.continue();
      });
      try {
        await button(page, 'Create group').click();
        await groupDrawer.getByRole('textbox', { name: 'Name', exact: true }).fill('Delayed group');
        await Promise.all([
          page.waitForRequest(delayedCreate),
          button(groupDrawer, 'Create group').click(),
        ]);
        await closeDrawer(page);

        await button(page, 'Create group').click();
        const name = groupDrawer.getByRole('textbox', { name: 'Name', exact: true });
        await name.fill('Keep this draft');
        releaseResponse.resolve();
        await expect(createdNotice).toBeVisible();
        await expect(name).toHaveValue('Keep this draft');
        expect(await permissionFixture.readGroup('Keep this draft')).toBeNull();
        await closeDrawer(page);
      } finally {
        releaseResponse.resolve();
        await page.unroute(delayedCreate);
      }
    }
  );

  permissionPolicyTest(
    'authors named policies and verifies resolved member delivery by OS',
    { tag: '@permission-policy-write' },
    async ({ baseURL, browser, page, permissionFixture }, testInfo) => {
      permissionPolicyTest.setTimeout(300_000);
      const {
        admin,
        member,
        ungroupedMember,
        managed,
        disabled,
        group,
        neutralGroup,
        disabledGroup,
        model,
      } = permissionFixture;
      const managedPath = groupsPath(managed);
      async function expectClientConfiguration(drawer: Locator, byokDisabled: boolean) {
        const configuration = drawer.getByRole('region', { name: 'Client configuration' });
        const autoApprove = configuration.getByRole('checkbox', { name: /^Disable auto-approve/ });
        const telemetry = configuration.getByRole('checkbox', { name: /^Disable telemetry/ });
        const costs = configuration.getByRole('checkbox', { name: /^Hide session costs/ });
        const byok = configuration.getByRole('checkbox', { name: /^Disable client BYOK/ });
        await expect(autoApprove).not.toBeChecked();
        await expect(telemetry).toBeChecked();
        await expect(costs).toBeChecked();
        await expect(byok).toBeChecked({ checked: byokDisabled });
        for (const checkbox of [autoApprove, telemetry, costs, byok]) {
          await expect(checkbox).toBeDisabled();
        }
      }

      await signInAs(page, admin.email, managedPath);
      await expect(page.getByText('No policies yet', { exact: true })).toBeVisible();
      await expect(button(page, 'Manage policies')).toHaveCount(0);
      await expect(page.getByRole('textbox', { name: 'Search groups' })).toHaveCount(0);

      await permissionPolicyTest.step(
        'Reject invalid JSON and duplicate keys without creating a policy',
        async () => {
          const before = await permissionFixture.readNamedPolicies();
          const drawer = await openPolicyCreator(page, 'agent_permissions');
          const name = drawer.getByLabel('Name', { exact: true });
          await expect(name).toHaveValue('Agent permissions');
          await expect(name).toBeFocused();
          await expect
            .poll(() => name.evaluate(input => (input as HTMLInputElement).selectionEnd))
            .toBe('Agent permissions'.length);
          await expect
            .poll(() => name.evaluate(input => (input as HTMLInputElement).selectionStart))
            .toBe(0);
          await name.fill('Invalid draft');
          const json = await openPolicyJson(drawer);

          await json.fill('{"tools":{"browser_open":"ask",}}');
          await button(drawer, 'Create policy').click();
          await expect(drawer.getByRole('alert')).toHaveText(/Invalid JSON near offset \d+\./);

          await json.fill('{"tools":{"browser_open":"ask","browser_open":"deny"}}');
          await button(drawer, 'Create policy').click();
          await expect(drawer.getByRole('alert')).toHaveText(
            'Duplicate key "browser_open" is not allowed.'
          );

          await button(drawer, 'Cancel').click();
          await expect(drawer).toHaveCount(0);
          expect(await permissionFixture.readNamedPolicies()).toEqual(before);
        }
      );

      await permissionPolicyTest.step(
        'Create named Agent Permissions and Client Configuration policies',
        async () => {
          await createNamedPolicy(page, policyNames.browser, 'agent_permissions', browserDocument);
          await createNamedPolicy(
            page,
            policyNames.privacy,
            'client_configuration',
            privacyDocument
          );
          await createNamedPolicy(
            page,
            policyNames.unlinked,
            'agent_permissions',
            unlinkedDocument
          );
          await createNamedPolicy(
            page,
            policyNames.groupAllow,
            'agent_permissions',
            groupAllowDocument
          );
          await createNamedPolicy(
            page,
            policyNames.telemetry,
            'client_configuration',
            telemetryDocument
          );
          await createNamedPolicy(
            page,
            policyNames.dollarValues,
            'client_configuration',
            dollarValuesDocument
          );
          await createNamedPolicy(
            page,
            policyNames.neutral,
            'client_configuration',
            neutralDocument
          );
          await createNamedPolicy(
            page,
            policyNames.shared,
            'agent_permissions',
            sharedInitialDocument
          );

          for (const name of Object.values(policyNames)) {
            await expect(policyRow(page, name)).toContainText('Unlinked');
          }

          const policies = await permissionFixture.readNamedPolicies();
          expect(policies.map(policy => policy.name).sort()).toEqual(
            Object.values(policyNames).sort()
          );
          expect(policies.every(policy => policy.attachments.length === 0)).toBe(true);
        }
      );

      await permissionPolicyTest.step(
        'Link one Agent Permissions default and one group configuration',
        async () => {
          const defaults = page.getByRole('list', { name: 'Default policies' });
          const rows = defaults.getByRole('listitem');
          const drawer = activeDrawer(page);
          const heading = drawer.getByRole('heading', { name: 'Default policies' });
          const kinds = ['Model access', 'Agent permissions', 'Client configuration'];
          await expect(rows).toHaveCount(3);
          await expect(button(page, 'Manage model access')).toHaveCount(0);
          await expect(button(page, 'Group Defaults')).toHaveCount(0);
          await expect(button(page, 'Inspect member policy')).toHaveCSS('border-top-width', '1px');
          for (const [label, icon] of [
            ['Model access', 'layers'],
            ['Agent permissions', 'shield-check'],
            ['Client configuration', 'monitor'],
          ]) {
            const row = rows.filter({ has: page.getByText(label, { exact: true }) });
            await expect(
              row.locator(`button > span:first-child > svg.lucide-${icon}`)
            ).toBeVisible();
            if (label !== 'Model access') await expect(row).toHaveText(label);
            await row.getByRole('button').click();
            await expect(heading).toBeVisible();
            for (const kind of kinds) {
              await expect(drawer.getByRole('combobox', { name: kind, exact: true })).toBeEnabled();
            }
            await expect(drawer.getByRole('textbox')).toHaveCount(0);
            await expect(drawer.getByRole('checkbox')).toHaveCount(0);
            await closeDrawer(page);
          }

          await button(defaults, 'Agent permissions').click();
          await selectGroupPolicy(page, 'Agent permissions', policyNames.browser);
          await expect(button(drawer, 'Configure agent permissions policy')).toBeVisible();
          await expectPolicyAttachments(permissionFixture, policyNames.browser, []);
          await closeDrawer(page);

          await button(defaults, 'Agent permissions').click();
          await expect(drawer.getByRole('combobox', { name: 'Agent permissions' })).toHaveText(
            'Use defaults'
          );
          await selectGroupPolicy(page, 'Agent permissions', policyNames.browser);
          await saveGroup(page);
          await expectPolicyAttachments(permissionFixture, policyNames.browser, [
            { type: 'default' },
          ]);

          await button(defaults, `Agent permissions ${policyNames.browser}`).click();
          await expect(heading).toBeVisible();
          const beforeDefaultDraft = await permissionFixture.readNamedPolicies();
          await button(drawer, 'Configure agent permissions policy').click();
          await (await openPolicyJson(drawer)).fill(JSON.stringify(unlinkedDocument));
          await button(drawer, 'Close drawer').click();
          await expect(button(drawer, 'Save changes')).toBeDisabled();
          await button(drawer, 'Configure agent permissions policy').click();
          await expect(await openPolicyJson(drawer)).toHaveValue(/browser_open/);
          await drawer.getByLabel('Name', { exact: true }).fill('Discarded default rename');
          await button(drawer, 'Apply').click();
          await expect(button(drawer, 'Save changes')).toBeEnabled();
          await closeDrawer(page);
          expect(await permissionFixture.readNamedPolicies()).toEqual(beforeDefaultDraft);

          await button(defaults, `Agent permissions ${policyNames.browser}`).click();
          await button(drawer, 'Configure agent permissions policy').click();
          await (await openPolicyJson(drawer)).fill(JSON.stringify(editedDefaultDocument));
          await button(drawer, 'Apply').click();
          expect(await permissionFixture.readNamedPolicies()).toEqual(beforeDefaultDraft);
          await saveGroup(page);
          expect(
            (await permissionFixture.readNamedPolicies()).find(
              policy => policy.name === policyNames.browser
            )?.document
          ).toEqual(editedDefaultDocument);

          await button(defaults, `Agent permissions ${policyNames.browser}`).click();
          await button(drawer, 'Configure agent permissions policy').click();
          await (await openPolicyJson(drawer)).fill(JSON.stringify(browserDocument));
          await button(drawer, 'Apply').click();
          await saveGroup(page);

          await button(page, `Edit ${group.name}`).click();
          await selectGroupPolicy(page, 'Agent permissions', policyNames.groupAllow);
          await selectGroupPolicy(page, 'Client configuration', policyNames.privacy);
          await expectPolicyAttachments(permissionFixture, policyNames.groupAllow, []);
          await expectPolicyAttachments(permissionFixture, policyNames.privacy, []);
          await capture(page, testInfo, 'named-policy-group-assignments');
          await saveGroup(page);
          await expectPolicyAttachments(permissionFixture, policyNames.groupAllow, [
            { type: 'group', groupId: group.id },
          ]);
          await expectPolicyAttachments(permissionFixture, policyNames.privacy, [
            { type: 'group', groupId: group.id },
          ]);
          const agentBadge = button(page, `Agent permissions policy: ${policyNames.groupAllow}`);
          const clientBadge = button(page, `Client configuration policy: ${policyNames.privacy}`);
          await expect(agentBadge).toBeVisible();
          await expect(clientBadge).toBeVisible();
          await expect(agentBadge.locator('svg')).toHaveCount(1);
          await expect(clientBadge.locator('svg')).toHaveCount(1);
          await agentBadge.hover();
          await expect(
            page.getByRole('tooltip', { name: 'Agent permissions policy' })
          ).toBeVisible();
          await clientBadge.click();
          await expect(activeDrawer(page).getByLabel('Name', { exact: true })).toHaveValue(
            group.name
          );
          await closeDrawer(page);
        }
      );

      await permissionPolicyTest.step(
        'Inspect Windows diagnostics with separate All OS and OS layers',
        async () => {
          await button(page, 'Inspect member policy').click();
          const drawer = activeDrawer(page);
          await drawer.getByLabel('Member', { exact: true }).selectOption(member.id);
          const revision = await permissionFixture.readRevision();
          await expect(drawer.getByText(`Revision ${revision}`, { exact: true })).toBeVisible();
          await expectClientConfiguration(drawer, true);

          const modelAccess = drawer.getByRole('region', { name: 'Model access' });
          const search = modelAccess.getByRole('searchbox', { name: 'Search models' });
          const modelRow = modelAccess.getByRole('listitem').filter({ hasText: model.slug });
          await expect(modelRow).toContainText('Allowed');
          await search.fill('not-a-model');
          await expect(modelAccess.getByText('No models match your search.')).toBeVisible();
          await search.fill(model.slug.toUpperCase());
          await expect(modelRow).toBeVisible();

          const agentPermissions = drawer.getByRole('region', { name: 'Agent permissions' });
          const json = agentPermissions.locator('pre');
          await expect(json).toBeVisible();
          await expect(agentPermissions.getByRole('textbox')).toHaveCount(0);
          const readPolicy = async () => JSON.parse((await json.textContent()) ?? '');
          const allOs = await readPolicy();
          expect(allOs.layers.map((layer: unknown) => JSON.stringify(layer)).sort()).toEqual(
            [browserAskLayer, browserAllowLayer].map(layer => JSON.stringify(layer)).sort()
          );
          expect(allOs).not.toHaveProperty('client_configuration');

          await drawer.getByLabel('Execution OS', { exact: true }).selectOption('windows');
          await expectClientConfiguration(drawer, true);
          await expect(json).toContainText('"browser_open": "deny"');
          const windows = await readPolicy();
          expect(windows.layers.map((layer: unknown) => JSON.stringify(layer)).sort()).toEqual(
            [browserAskLayer, browserDenyLayer, browserAllowLayer]
              .map(layer => JSON.stringify(layer))
              .sort()
          );

          await expect(search).toHaveValue(model.slug.toUpperCase());
          await expect(modelRow).toBeVisible();
          await capture(page, testInfo, 'named-policy-diagnostics-windows');
          await closeDrawer(page);
        }
      );

      await permissionPolicyTest.step(
        'Verify the member bearer response and exact-scope ETags',
        async () => {
          const client = await createMemberPolicyClient({
            browser,
            baseURL,
            email: member.email,
            pagePath: managedPath,
            organization: managed,
          });
          try {
            await expect(button(client.contextPage, 'Inspect member policy')).toHaveCount(0);
            await expect(button(client.contextPage, 'Create policy')).toHaveCount(0);
            await expect(button(client.contextPage, 'Create group')).toHaveCount(0);
            await expect(client.contextPage.getByText(group.name, { exact: true })).toBeVisible();
            const revision = await permissionFixture.readRevision();
            const expected = (layers: unknown[]) => ({
              organization: managed,
              revision,
              layers,
              clientConfiguration: privacyDocument,
            });

            const omitted = await expectMemberPolicyResponse({
              ...expected([browserAskLayer, browserAllowLayer]),
              response: await client.getPolicy(),
            });
            const linux = await expectMemberPolicyResponse({
              ...expected([browserAskLayer, browserAllowLayer]),
              response: await client.getPolicy('linux', { encoding: 'br' }),
            });
            const other = await expectMemberPolicyResponse({
              ...expected([browserAskLayer, browserAllowLayer]),
              response: await client.getPolicy('other'),
            });
            const windows = await expectMemberPolicyResponse({
              ...expected([browserAskLayer, browserDenyLayer, browserAllowLayer]),
              response: await client.getPolicy('windows'),
            });
            expect(other.body.policy).toEqual(omitted.body.policy);
            expect(linux.body.policy).toEqual(omitted.body.policy);
            expect(windows.etag).not.toBe(linux.etag);

            await expectPolicyRevalidation(client, linux.etag);
            await expectPolicyNotModified(
              await client.getPolicy('windows', { etag: windows.etag }),
              windows.etag
            );

            const linuxFromWindowsEtag = await expectMemberPolicyResponse({
              ...expected([browserAskLayer, browserAllowLayer]),
              response: await client.getPolicy('linux', { etag: windows.etag }),
            });
            expect(linuxFromWindowsEtag.etag).toBe(linux.etag);

            await button(page, `Edit ${group.name}`).click();
            const drawer = activeDrawer(page);
            await button(drawer, 'Configure client configuration policy').click();
            await drawer.getByRole('checkbox', { name: /^Disable client BYOK/ }).uncheck();
            await button(drawer, 'Apply').click();
            expect((await client.getPolicy('linux', { etag: linux.etag })).status).toBe(304);

            await saveGroup(page);
            const cleared = await expectMemberPolicyResponse({
              organization: managed,
              revision: revision + 1,
              layers: [browserAskLayer, browserAllowLayer],
              clientConfiguration: combinedClientFlags,
              response: await client.getPolicy('linux', { etag: linux.etag }),
            });
            expect(cleared.etag).not.toBe(linux.etag);
            expect((await client.getPolicy('linux', { etag: cleared.etag })).status).toBe(304);
          } finally {
            await client.context.close();
          }
        }
      );

      await permissionPolicyTest.step(
        'Verify unlisted organization ETags across encodings',
        async () => {
          const client = await createMemberPolicyClient({
            browser,
            baseURL,
            email: member.email,
            pagePath: groupsPath(disabled),
            organization: disabled,
          });
          try {
            const response = await client.getPolicy('linux', { encoding: 'br' });
            const etag = expectPolicyResponseHeaders(response);
            const { organization_id } = z
              .object({ organization_id: z.uuid(), managed: z.literal(false) })
              .parse(await response.json());
            expect(organization_id).toBe(disabled.id);
            await expectPolicyRevalidation(client, etag);
          } finally {
            await client.context.close();
          }
        }
      );

      await permissionPolicyTest.step(
        'Resolve each Client Configuration flag from an independent policy',
        async () => {
          await button(page, `Edit ${group.name}`).click();
          await selectGroupPolicy(page, 'Client configuration', policyNames.telemetry);
          await saveGroup(page);
          await expectPolicyAttachments(permissionFixture, policyNames.telemetry, [
            { type: 'group', groupId: group.id },
          ]);
          await button(page, `Edit ${neutralGroup.name}`).click();
          await selectGroupPolicy(page, 'Client configuration', policyNames.dollarValues);
          await saveGroup(page);
          await expectPolicyAttachments(permissionFixture, policyNames.dollarValues, [
            { type: 'group', groupId: neutralGroup.id },
          ]);
          await expectPolicyAttachments(permissionFixture, policyNames.privacy, []);

          await button(page, 'Inspect member policy').click();
          const drawer = activeDrawer(page);
          await drawer.getByLabel('Member', { exact: true }).selectOption(member.id);
          await expectClientConfiguration(drawer, false);
          await expectPolicyAttachments(permissionFixture, policyNames.neutral, []);
          await closeDrawer(page);
        }
      );

      await permissionPolicyTest.step(
        'Reuse one agent policy in two groups, edit it once, and resolve the edit twice',
        async () => {
          await button(page, `Edit ${group.name}`).click();
          await selectGroupPolicy(page, 'Agent permissions', policyNames.shared);
          await saveGroup(page);

          await button(page, `Edit ${neutralGroup.name}`).click();
          await selectGroupPolicy(page, 'Agent permissions', policyNames.shared);
          await saveGroup(page);
          await expectPolicyAttachments(permissionFixture, policyNames.shared, [
            { type: 'group', groupId: group.id },
            { type: 'group', groupId: neutralGroup.id },
          ]);

          await expect(policyRow(page, policyNames.shared)).toContainText('2 attachments');
          await button(page, `Edit ${group.name}`).click();
          let drawer = activeDrawer(page);
          await button(drawer, 'Configure agent permissions policy').click();
          await expect(
            drawer.getByRole('heading', { name: 'Edit policy', exact: true })
          ).toBeVisible();
          await expect(drawer.getByLabel('Name', { exact: true })).toHaveValue(policyNames.shared);
          await capture(page, testInfo, 'named-policy-editor');
          await (await openPolicyJson(drawer)).fill(JSON.stringify(sharedEditedDocument, null, 2));
          await button(drawer, 'Apply').click();
          expect(
            (await permissionFixture.readNamedPolicies()).find(
              policy => policy.name === policyNames.shared
            )?.document
          ).toEqual(sharedInitialDocument);
          await saveGroup(page);
          await expect(policyRow(page, policyNames.shared)).toContainText('2 attachments');

          const stored = (await permissionFixture.readNamedPolicies()).find(
            policy => policy.name === policyNames.shared
          );
          expect(stored?.document).toEqual(sharedEditedDocument);

          await button(page, 'Inspect member policy').click();
          drawer = activeDrawer(page);
          await drawer.getByLabel('Member', { exact: true }).selectOption(member.id);
          const json = drawer.getByRole('region', { name: 'Agent permissions' }).locator('pre');
          await expect(json).toContainText('"edit": "deny"');
          const effective = JSON.parse((await json.textContent()) ?? '');
          expect(effective.layers.map((layer: unknown) => JSON.stringify(layer)).sort()).toEqual(
            [browserAskLayer, editDenyLayer].map(layer => JSON.stringify(layer)).sort()
          );
          await closeDrawer(page);

          const client = await createMemberPolicyClient({
            browser,
            baseURL,
            email: member.email,
            pagePath: managedPath,
            organization: managed,
          });
          try {
            await expectMemberPolicyResponse({
              organization: managed,
              revision: await permissionFixture.readRevision(),
              layers: [browserAskLayer, editDenyLayer],
              clientConfiguration: combinedClientFlags,
              response: await client.getPolicy('linux'),
            });
          } finally {
            await client.context.close();
          }
        }
      );

      await permissionPolicyTest.step(
        'Delete an attached policy in place and fall back to defaults',
        async () => {
          const row = policyRow(page, policyNames.shared);
          await expect(row).toContainText('2 attachments');
          await row.hover();
          await button(row, `Delete ${policyNames.shared}`).click();
          const confirm = page.getByRole('dialog', { name: `Delete ${policyNames.shared}?` });
          await expect(confirm).toContainText('fall back to the defaults');
          await button(confirm, 'Cancel').click();
          await expect(row).toContainText('2 attachments');
          await row.hover();
          await button(row, `Delete ${policyNames.shared}`).click();
          await button(confirm, 'Delete policy').click();
          await expect(row).toHaveCount(0);

          await expect
            .poll(async () =>
              (await permissionFixture.readNamedPolicies()).some(
                policy => policy.name === policyNames.shared
              )
            )
            .toBe(false);
          await expectPolicyAttachments(permissionFixture, policyNames.browser, [
            { type: 'default' },
          ]);
          await expect(button(page, `Agent permissions policy: ${policyNames.shared}`)).toHaveCount(
            0
          );
          for (const linkedGroup of [group, neutralGroup]) {
            await button(page, `Edit ${linkedGroup.name}`).click();
            await expect(
              activeDrawer(page).getByRole('combobox', { name: 'Agent permissions' })
            ).toHaveText('Use defaults');
            await closeDrawer(page);
          }
          const unlinked = policyRow(page, policyNames.unlinked);
          await unlinked.hover();
          await button(unlinked, `Delete ${policyNames.unlinked}`).click();
          await button(
            page.getByRole('dialog', { name: `Delete ${policyNames.unlinked}?` }),
            'Delete policy'
          ).click();
          await expect(unlinked).toHaveCount(0);
        }
      );

      await permissionPolicyTest.step(
        'Show the group model override only for its member',
        async () => {
          const defaults = page.getByRole('list', { name: 'Default policies' });
          await defaults.getByRole('button', { name: /^Model access/ }).click();
          await selectGroupPolicy(page, 'Model access', 'No model access');
          await saveGroup(page);

          await button(page, `Edit ${group.name}`).click();
          await selectGroupPolicy(page, 'Model access', 'Specific models and providers');
          await button(activeDrawer(page), 'Configure (0 models enabled)').click();
          const editor = activeDrawer(page);
          await editor.getByRole('checkbox', { name: new RegExp(model.name) }).check();
          await button(editor, 'Apply').click();
          await saveGroup(page);

          await button(page, 'Inspect member policy').click();
          const drawer = activeDrawer(page);
          const select = drawer.getByLabel('Member', { exact: true });
          const modelRow = drawer.getByRole('listitem').filter({ hasText: model.slug });
          await select.selectOption(member.id);
          await expect(modelRow).toContainText('Allowed');
          await select.selectOption(ungroupedMember.id);
          await expect(modelRow).toContainText('Blocked');
          await closeDrawer(page);
        }
      );

      await permissionPolicyTest.step(
        'Leave the disabled Enterprise tenant on the existing Groups UI',
        async () => {
          const [list] = await Promise.all([
            page.waitForResponse(response =>
              response.url().includes('organizations.groups.adminPermissionPolicy.list')
            ),
            page.goto(groupsPath(disabled)),
          ]);
          expect(await list.json()).toContainEqual({
            result: { data: expect.objectContaining({ managed: false, policies: [] }) },
          });

          const defaults = page.getByRole('list', { name: 'Default policies' });
          await expect(defaults.getByRole('listitem')).toHaveCount(1);
          const modelAccess = defaults.getByRole('button', { name: /^Model access/ });
          await expect(modelAccess).toContainText('All organization-approved models');
          await expect(page.getByText(disabledGroup.name, { exact: true })).toBeVisible();
          await expect(button(page, 'Group Defaults')).toHaveCount(0);
          await expect(button(page, 'Policies')).toHaveCount(0);
          await expect(button(page, 'Inspect member policy')).toHaveCount(0);
          await expect(button(page, `Permissions for ${disabledGroup.name}`)).toHaveCount(0);

          const drawer = activeDrawer(page);
          for (const action of ['Create group', `Edit ${disabledGroup.name}`]) {
            await button(page, action).click();
            await expect(drawer.getByRole('combobox')).toHaveCount(1);
            await expect(drawer.getByRole('combobox', { name: 'Model access' })).toBeVisible();
            await expect(drawer.getByRole('alert')).toHaveCount(0);
            await closeDrawer(page);
          }

          await modelAccess.click();
          await expect(
            drawer.getByRole('heading', { name: 'Default policies', exact: true })
          ).toBeVisible();
          await expect(drawer.getByRole('combobox')).toHaveCount(1);
          await expect(drawer.getByRole('combobox', { name: 'Model access' })).toHaveText(
            'All organization-approved models'
          );
          await selectGroupPolicy(page, 'Model access', 'No model access');
          await saveGroup(page);
          await expect(modelAccess).toContainText('No model access');
        }
      );
    }
  );
});
