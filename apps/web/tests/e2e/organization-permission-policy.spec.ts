import { expect, test } from '@chromatic-com/playwright';
import type { Browser, BrowserContext, Locator, Page, TestInfo } from '@playwright/test';
import { createDrizzleClient } from '@kilocode/db/client';
import { kilocode_users, organization_memberships } from '@kilocode/db/schema';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { and, eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import {
  NamedMemberPermissionPolicyV2Schema,
  NamedPolicyV2DocumentSchema,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.schema';
import type { PermissionPolicyExecutionOs } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { permissionPolicyTest } from './organization-permission-policy-fixture';
import { signInAs } from '../uts/session';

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
  shell: {
    allowed_shells: ['bash', 'powershell', 'zsh'],
    fallback: 'ask',
    rules: [],
  },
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

const browserAskLayer = { schema_version: 2, tools: { browser_open: 'ask' } };
const browserDenyLayer = { schema_version: 2, tools: { browser_open: 'deny' } };
const browserAllowLayer = { schema_version: 2, tools: { browser_open: 'allow' } };
const editDenyLayer = { schema_version: 2, tools: { edit: 'deny' } };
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
const textbox = (scope: Page | Locator, name: string) =>
  scope.getByRole('textbox', { name, exact: true });
const activeDrawer = (page: Page) => page.getByRole('dialog', { name: 'Drawer panel' }).last();
const groupsPath = (organization: { id: string }) => `/organizations/${organization.id}/groups`;

async function openAs(page: Page, email: string, path: string) {
  await signInAs(page.context(), email);
  await page.goto(path);
  await page.waitForURL(url => url.pathname === path, { timeout: 60_000 });
}

async function closeDrawer(page: Page) {
  await activeDrawer(page).getByRole('button', { name: 'Close drawer' }).click();
  await expect(page.getByRole('dialog', { name: 'Drawer panel' })).toHaveCount(0);
}

async function capture(page: Page, testInfo: TestInfo, name: string, expectDrawer = true) {
  const path = testInfo.outputPath(`${name}.png`);
  if (expectDrawer) {
    await expect(activeDrawer(page).getByRole('button', { name: 'Close drawer' })).toBeInViewport({
      ratio: 1,
    });
  }
  await page.screenshot({
    path,
    animations: 'disabled',
    style: '[data-sonner-toaster] { visibility: hidden; }',
  });
  await testInfo.attach(name, { path, contentType: 'image/png' });
}

const policyRow = (page: Page, name: string) =>
  page.getByRole('listitem').filter({ has: button(page, `Edit ${name}`) });
const supportNotice = (scope: Page | Locator) =>
  scope.getByRole('region', { name: 'Supported clients' });

async function expectSupportNotice(scope: Page | Locator) {
  const notice = supportNotice(scope);
  await expect(notice).toBeVisible();
  await expect(
    notice.getByRole('heading', { name: 'Supported clients', exact: true })
  ).toBeVisible();
  const clients = notice.getByRole('listitem');
  await expect(clients).toHaveCount(3);
  await expect(clients.nth(0)).toHaveText('Kilo Code for VS Code 7.11.3+');
  await expect(clients.nth(1)).toHaveText('Kilo CLI/TUI 7.11.3+');
  await expect(clients.nth(2)).toHaveText('Kilo for JetBrains 7.2.1-rc.27+ (bundled Core 7.11.3)');
  await expect(notice).toContainText('Cloud Agents are not supported yet.');
}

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
  await expectSupportNotice(drawer);
  return drawer;
}

async function openPolicyJson(drawer: Locator) {
  const tab = drawer.getByRole('tab', { name: 'JSON', exact: true });
  const json = drawer.getByLabel('Policy JSON', { exact: true });
  await expect(tab.or(json)).toBeVisible();
  if (await tab.count()) {
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  }
  return json;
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
    await expect(drawer.getByRole('tab', { name: 'JSON', exact: true })).toHaveCount(0);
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
  await openAs(contextPage, params.email, params.pagePath);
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
    schema_version: 2,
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
        managedStates: { managed: boolean; disabled: boolean }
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
            { id: managed.id, managed: managedStates.managed },
            { id: disabled.id, managed: managedStates.disabled },
          ])
        );
      }

      await expectClientContext(null, { managed: false, disabled: false });
      const clearManagedLock = await permissionFixture.attachOrganizationLock(managed.id);
      const clearSecondLock = await permissionFixture.attachOrganizationLock(disabled.id);
      await expectClientContext(managed, { managed: true, disabled: false });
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
      await expectClientContext(managed, { managed: true, disabled: false });
      await clearManagedLock();
      await expectClientContext(null, { managed: false, disabled: false });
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
    async ({ baseURL, browser, page, permissionFixture }, testInfo) => {
      permissionPolicyTest.setTimeout(180_000);
      const { admin, member, managed, group } = permissionFixture;
      const attachedLegacyName = 'Attached schema v1 policy';
      const unattachedLegacyName = 'Unattached schema v1 policy';
      await permissionFixture.seedLegacyAgentPolicy(attachedLegacyName, true);
      await permissionFixture.seedLegacyAgentPolicy(unattachedLegacyName);
      await openAs(page, admin.email, groupsPath(managed));

      for (const name of [attachedLegacyName, unattachedLegacyName]) {
        const row = policyRow(page, name);
        await expect(row).toContainText('Inactive schema 1', { timeout: 20_000 });
        await expect(button(row, `Edit ${name}`)).toBeDisabled();
      }

      const canceledName = 'Canceled schema v2 shell policy';
      const canceledEditor = await openPolicyCreator(page, 'agent_permissions');
      const canceledBuiltIn = canceledEditor.getByRole('tab', {
        name: 'Built-in & Shell',
        exact: true,
      });
      await expect(canceledBuiltIn).toHaveAttribute('aria-selected', 'true');
      const canceledBuiltInPanel = canceledEditor.getByRole('tabpanel', {
        name: 'Built-in & Shell',
      });
      await expect(
        canceledEditor.getByRole('table', { name: 'Shell commands rules', exact: true })
      ).toBeVisible();
      await expect(button(canceledEditor, 'Add command')).toBeVisible();
      for (const shell of ['Bash', 'PowerShell', 'zsh']) {
        await expect(button(canceledEditor, `Allow ${shell} shell`)).toHaveAttribute(
          'aria-pressed',
          'true'
        );
      }
      await button(canceledEditor, 'Allow Bash shell').click();
      await expect(
        button(canceledEditor, 'Ask default for shell commands in All OS')
      ).toHaveAttribute('aria-pressed', 'true');
      await button(canceledEditor, 'Ask default for shell commands in All OS').click();
      await expect(
        button(canceledEditor, 'Reset default for shell commands in All OS')
      ).toBeDisabled();
      expect(JSON.parse(await (await openPolicyJson(canceledEditor)).inputValue())).toEqual({
        shell: {
          allowed_shells: ['bash', 'powershell', 'zsh'],
          fallback: 'ask',
          rules: [],
        },
      });
      await canceledBuiltIn.click();
      const canceledOsFilter = canceledBuiltInPanel.getByLabel('Operating system', { exact: true });
      await canceledOsFilter.click();
      await page.getByRole('option', { name: 'Linux', exact: true }).click();
      await button(canceledEditor, 'Add command').click();
      const canceledRuleTable = canceledEditor.getByRole('table', {
        name: 'Shell commands rules',
        exact: true,
      });
      await canceledRuleTable
        .getByRole('textbox', { name: 'Pattern 1 for Shell commands', exact: true })
        .fill('npm *');
      await button(
        canceledRuleTable,
        'Operating system for pattern 1 for Shell commands: Linux'
      ).click();
      await page.getByRole('menuitemradio', { name: 'Windows', exact: true }).click();
      await expect(
        canceledRuleTable.getByRole('textbox', {
          name: 'Pattern 1 for Shell commands',
          exact: true,
        })
      ).toHaveCount(0);
      await expect(
        canceledBuiltInPanel.getByRole('searchbox', { name: 'Search rules' })
      ).toBeFocused();
      await canceledEditor.getByLabel('Name', { exact: true }).fill(canceledName);
      await button(canceledEditor, 'Cancel').click();
      await expect(activeDrawer(page)).toHaveCount(0);
      expect(
        (await permissionFixture.readNamedPolicies()).find(policy => policy.name === canceledName)
      ).toBeUndefined();

      const clientConfigurationName = 'Schema v2 client configuration';
      const clientConfigurationDocument = { disable_telemetry: true };
      await createNamedPolicy(
        page,
        clientConfigurationName,
        'client_configuration',
        clientConfigurationDocument
      );

      const currentName = 'Schema v2 browser policy';
      const initialDocument = {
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
      const currentEditor = await openPolicyCreator(page, 'agent_permissions');
      await currentEditor.getByLabel('Name', { exact: true }).fill(currentName);
      const currentJson = await openPolicyJson(currentEditor);
      await currentJson.fill(JSON.stringify(initialDocument, null, 2));
      const currentMcpTab = currentEditor.getByRole('tab', { name: 'MCP & Custom', exact: true });
      await currentMcpTab.click();
      const currentMcpPanel = currentEditor.getByRole('tabpanel', { name: 'MCP & Custom' });
      const currentMcp = currentMcpPanel.getByRole('region', { name: 'MCP tools' });
      await expect(button(currentMcp, 'Ask default for mcp tools in All OS')).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      await expect(
        currentMcp.getByRole('textbox', { name: 'Pattern 1 for MCP tools', exact: true })
      ).toHaveValue('search*');
      await expect(
        currentMcp.getByRole('textbox', {
          name: 'URL constraint 1 for MCP tools',
          exact: true,
        })
      ).toHaveValue('https://mcp.test/*');
      await button(currentMcp, 'About URL constraint').click();
      await expect(page.getByText(/Optionally require an exact HTTP\(S\) host\./)).toBeVisible();
      await page.keyboard.press('Escape');
      const currentCustom = currentMcpPanel.getByRole('region', { name: 'Custom tools' });
      await expect(
        button(currentCustom, 'Deny default for custom tools in All OS')
      ).toHaveAttribute('aria-pressed', 'true');
      await expect(
        currentCustom.getByRole('textbox', { name: 'Pattern 1 for Custom tools', exact: true })
      ).toHaveValue('deploy*');
      await expect(
        currentCustom.getByRole('combobox', { name: 'Source constraint 1 for Custom tools' })
      ).toHaveText('Tool file');
      const source = currentCustom.getByRole('combobox', {
        name: 'Source constraint 1 for Custom tools',
      });
      const sourceCell = source.locator('..');
      const unfocused = await sourceCell.evaluate(cell => getComputedStyle(cell).boxShadow);
      await textbox(currentCustom, 'Pattern 1 for Custom tools').press('Tab');
      await expect(source).toBeFocused();
      await expect(sourceCell).not.toHaveCSS('box-shadow', unfocused);
      await button(currentCustom, 'About Source constraint').click();
      await expect(
        page.getByText(
          'Optionally limit the rule to trusted plugin or project tool-file provenance.'
        )
      ).toBeVisible();
      await page.keyboard.press('Escape');
      const mcpCustomSearch = currentMcpPanel.getByRole('searchbox', { name: 'Search rules' });
      await mcpCustomSearch.fill('https://mcp.test');
      await expect(textbox(currentMcp, 'Pattern 1 for MCP tools')).toBeVisible();
      await expect(textbox(currentCustom, 'Pattern 1 for Custom tools')).toHaveCount(0);
      await mcpCustomSearch.fill('Tool file');
      await expect(textbox(currentMcp, 'Pattern 1 for MCP tools')).toHaveCount(0);
      await expect(textbox(currentCustom, 'Pattern 1 for Custom tools')).toBeVisible();
      await mcpCustomSearch.clear();
      await capture(page, testInfo, 'permission-policy-mcp-custom-editor');
      const currentBuiltIn = currentEditor.getByRole('tab', {
        name: 'Built-in & Shell',
        exact: true,
      });
      await currentBuiltIn.click();
      const currentBuiltInPanel = currentEditor.getByRole('tabpanel', {
        name: 'Built-in & Shell',
      });
      await expect(button(currentEditor, 'Allow Bash shell')).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      await expect(button(currentEditor, 'Deny PowerShell shell')).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      await expect(button(currentEditor, 'Allow zsh shell')).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      await expect(
        button(currentEditor, 'Deny default for shell commands in All OS')
      ).toHaveAttribute('aria-pressed', 'true');
      await openPolicyJson(currentEditor);
      expect(JSON.parse(await currentJson.inputValue())).toEqual(initialDocument);
      await currentBuiltIn.click();

      const searchRules = currentBuiltInPanel.getByRole('searchbox', { name: 'Search rules' });
      const operatingSystem = currentBuiltInPanel.getByLabel('Operating system', { exact: true });
      await searchRules.fill('External Directory');
      await expect(currentEditor.getByText('External Directory', { exact: true })).toBeVisible();
      await expect(currentEditor.getByText('Shell commands', { exact: true })).toHaveCount(0);
      await searchRules.clear();

      await operatingSystem.click();
      await page.getByRole('option', { name: 'Windows', exact: true }).click();
      await searchRules.fill('deny');
      await expect(currentEditor.getByRole('region', { name: 'Shell commands' })).toHaveCount(0);
      await searchRules.clear();
      await operatingSystem.click();
      await page.getByRole('option', { name: 'All OS', exact: true }).click();

      await button(currentEditor, 'Ask default for External Directory').click();
      const externalDirectory = currentEditor.getByRole('table', {
        name: 'External Directory rules',
      });
      await button(currentEditor, 'Add path').first().click();
      await externalDirectory
        .getByRole('textbox', { name: 'Pattern 1 for External Directory' })
        .fill('/tmp/*');
      await button(externalDirectory, 'Allow pattern 1 for External Directory').click();

      await button(currentEditor, 'Deny default for Read').click();
      await searchRules.fill('deny');
      await expect(currentEditor.getByRole('region', { name: 'Read' })).toBeVisible();
      await searchRules.clear();
      const readRules = currentEditor.getByRole('table', { name: 'Read rules' });
      await currentEditor
        .getByRole('region', { name: 'Read' })
        .getByRole('button', { name: 'Add path' })
        .click();
      await readRules.getByRole('textbox', { name: 'Pattern 1 for Read' }).fill('src/**/*.ts');
      await button(readRules, 'Allow pattern 1 for Read').click();
      await searchRules.fill('src/**/*.ts');
      const readPattern = readRules.getByRole('textbox', { name: 'Pattern 1 for Read' });
      await expect(readPattern).toBeVisible();
      await readPattern.fill('other/**');
      await expect(readPattern).toBeVisible();
      await expect(readPattern).toBeFocused();
      await readPattern.fill('src/**/*.ts');
      await searchRules.clear();

      await button(currentEditor, 'Ask default for Edit').click();
      const editRules = currentEditor.getByRole('table', { name: 'Edit rules' });
      await currentEditor
        .getByRole('region', { name: 'Edit' })
        .getByRole('button', { name: 'Add path' })
        .click();
      await editRules.getByRole('textbox', { name: 'Pattern 1 for Edit' }).fill('src/**');
      await button(editRules, 'Deny pattern 1 for Edit').click();

      await button(currentEditor, 'Allow default for glob').click();
      await button(currentEditor, 'Deny default for grep').click();
      await button(currentEditor, 'Ask default for task').click();
      await currentEditor.getByRole('switch', { name: 'Allow unrestricted mode' }).click();

      await button(currentEditor, 'Allow PowerShell shell').click();
      await button(currentEditor, 'Deny zsh shell').click();
      await button(currentEditor, 'Ask default for shell commands in All OS').click();
      const shellTable = currentEditor.getByRole('table', {
        name: 'Shell commands rules',
        exact: true,
      });
      await button(currentEditor, 'Add command').click();
      const firstCommand = shellTable.getByRole('textbox', {
        name: 'Pattern 1 for Shell commands',
        exact: true,
      });
      const secondCommand = shellTable.getByRole('textbox', {
        name: 'Pattern 2 for Shell commands',
        exact: true,
      });
      await secondCommand.fill('git *');
      await button(shellTable, 'Reorder pattern 2 for Shell commands').press('ArrowUp');
      await expect(firstCommand).toHaveValue('git *');
      await expect(secondCommand).toHaveValue('git status*');
      await button(shellTable, 'Reorder pattern 1 for Shell commands').press('ArrowDown');
      await expect(firstCommand).toHaveValue('git status*');
      await expect(secondCommand).toHaveValue('git *');
      await button(shellTable, 'Reorder pattern 2 for Shell commands').press('ArrowUp');
      await expect(firstCommand).toHaveValue('git *');
      await expect(secondCommand).toHaveValue('git status*');
      await button(currentEditor, 'Deny default for shell commands in All OS').click();
      await button(currentEditor, 'Reset default for shell commands in All OS').click();
      await expect(
        button(currentEditor, 'Ask default for shell commands in All OS')
      ).toHaveAttribute('aria-pressed', 'true');
      await expect(firstCommand).toHaveValue('git *');
      await expect(secondCommand).toHaveValue('git status*');

      await operatingSystem.click();
      await page.getByRole('option', { name: 'macOS', exact: true }).click();
      for (const shell of ['Bash', 'PowerShell', 'zsh']) {
        await button(currentEditor, `Deny ${shell} shell`).click();
      }
      await expect(shellTable).toBeVisible();
      await expect(button(currentEditor, 'Add command')).toBeVisible();

      const importButton = button(currentEditor, 'Import permissions');
      await importButton.click();
      await page.getByRole('button', { name: /^Paste from clipboard/ }).click();
      const pasteDialog = page.getByRole('dialog', { name: 'Paste from clipboard' });
      await pasteDialog
        .getByRole('textbox', { name: 'Kilo configuration' })
        .fill('{"permission":{"bash":{"npm *":"deny"}}}');
      await button(pasteDialog, 'Import').click();
      const importDestination = currentEditor.getByLabel('Import destination', { exact: true });
      await importDestination.click();
      await page.getByRole('option', { name: 'Linux', exact: true }).click();
      await button(currentEditor, 'Add rules').click();

      const expectedCurrentDocument = {
        ...initialDocument,
        unrestricted_mode: 'allow',
        tools: {
          ...initialDocument.tools,
          external_directory: {
            fallback: 'ask',
            rules: [{ pattern: '/tmp/*', action: 'allow' }],
          },
          read: {
            fallback: 'deny',
            rules: [{ pattern: 'src/**/*.ts', action: 'allow' }],
          },
          edit: {
            fallback: 'ask',
            rules: [{ pattern: 'src/**', action: 'deny' }],
          },
          glob: 'allow',
          grep: 'deny',
          task: 'ask',
        },
        shell: {
          allowed_shells: ['bash', 'powershell'],
          fallback: 'ask',
          rules: [
            { pattern: 'git *', action: 'ask' },
            { pattern: 'git status*', action: 'allow' },
          ],
        },
        by_os: {
          windows: initialDocument.by_os.windows,
          macos: {
            shell: { allowed_shells: [], fallback: 'ask', rules: [] },
          },
          linux: {
            tools: {},
            shell: {
              allowed_shells: ['bash', 'powershell', 'zsh'],
              fallback: 'ask',
              rules: [{ pattern: 'npm *', action: 'deny' }],
            },
          },
        },
      };
      expect(JSON.parse(await (await openPolicyJson(currentEditor)).inputValue())).toEqual(
        expectedCurrentDocument
      );
      await button(currentEditor, 'Create policy').click();
      await expect(currentEditor).toHaveCount(0);
      const current = (await permissionFixture.readNamedPolicies()).find(
        policy => policy.name === currentName
      );
      expect(current).toMatchObject({ schema_version: 2, document: expectedCurrentDocument });
      expect(
        NamedPolicyV2DocumentSchema.parse({
          kind: 'agent_permissions',
          document: current?.document,
        }).document
      ).toEqual(expectedCurrentDocument);
      expect(
        (await permissionFixture.readNamedPolicies()).find(
          policy => policy.name === clientConfigurationName
        )
      ).toMatchObject({ schema_version: 2, document: clientConfigurationDocument });

      const stagedName = 'Staged schema v2 policy';
      const stagedDocument = {
        shell: {
          allowed_shells: ['bash', 'powershell', 'zsh'],
          fallback: 'ask',
          rules: [],
        },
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
          windows: {
            mcp_tools: {
              fallback: 'ask',
              rules: [{ pattern: 'windows_*', action: 'deny' }],
            },
          },
        },
      };

      async function authorStagedPolicy(editor: Locator) {
        await editor.getByLabel('Name', { exact: true }).fill(stagedName);
        await editor.getByRole('tab', { name: 'MCP & Custom', exact: true }).click();
        const mcpCustom = editor.getByRole('tabpanel', { name: 'MCP & Custom' });
        const operatingSystem = mcpCustom.getByLabel('Operating system', { exact: true });
        const mcp = mcpCustom.getByRole('region', { name: 'MCP tools' });
        const mcpRules = mcp.getByRole('table', { name: 'MCP tools rules' });
        await button(mcp, 'Deny default for mcp tools in All OS').click();
        await button(mcp, 'Add rule').click();
        await textbox(mcpRules, 'Pattern 1 for MCP tools').fill('local_*');
        await button(mcpRules, 'Allow pattern 1 for MCP tools').click();
        await button(mcp, 'Add rule').click();
        await textbox(mcpRules, 'Pattern 2 for MCP tools').fill('catalog_*');
        await button(mcpRules, 'Deny pattern 2 for MCP tools').click();
        await mcpRules
          .getByLabel('URL constraint 2 for MCP tools')
          .fill('https://mcp.test/catalog/*');
        await button(mcp, 'Reset default for mcp tools in All OS').click();
        await expect(button(mcp, 'Ask default for mcp tools in All OS')).toHaveAttribute(
          'aria-pressed',
          'true'
        );
        await expect(textbox(mcpRules, 'Pattern 1 for MCP tools')).toHaveValue('local_*');
        await expect(textbox(mcpRules, 'Pattern 2 for MCP tools')).toHaveValue('catalog_*');
        await button(mcp, 'Deny default for mcp tools in All OS').click();
        await button(mcpRules, 'Reorder pattern 2 for MCP tools').press('ArrowUp');
        await expect(textbox(mcpRules, 'Pattern 1 for MCP tools')).toHaveValue('catalog_*');
        await expect(textbox(mcpRules, 'Pattern 2 for MCP tools')).toHaveValue('local_*');
        await button(mcpRules, 'Reorder pattern 1 for MCP tools').dragTo(
          textbox(mcpRules, 'Pattern 2 for MCP tools')
        );
        await expect(textbox(mcpRules, 'Pattern 1 for MCP tools')).toHaveValue('local_*');
        await button(mcpRules, 'Reorder pattern 2 for MCP tools').press('ArrowUp');

        const custom = mcpCustom.getByRole('region', { name: 'Custom tools' });
        const customRules = custom.getByRole('table', { name: 'Custom tools rules' });
        await button(custom, 'Allow default for custom tools in All OS').click();
        await button(custom, 'Add rule').click();
        await textbox(customRules, 'Pattern 1 for Custom tools').fill('deploy_*');
        await button(customRules, 'Deny pattern 1 for Custom tools').click();
        await customRules
          .getByRole('combobox', { name: 'Source constraint 1 for Custom tools' })
          .click();
        await page.getByRole('option', { name: 'Tool file', exact: true }).click();
        await button(custom, 'Add rule').click();
        await textbox(customRules, 'Pattern 2 for Custom tools').fill('lint_*');
        await customRules
          .getByRole('combobox', { name: 'Source constraint 2 for Custom tools' })
          .click();
        await page.getByRole('option', { name: 'Plugin', exact: true }).click();

        await operatingSystem.click();
        await page.getByRole('option', { name: 'Windows', exact: true }).click();
        await button(mcp, 'Add rule').click();
        await textbox(mcpRules, 'Pattern 1 for MCP tools').fill('windows_*');
        await button(mcpRules, 'Deny pattern 1 for MCP tools').click();
        await button(mcp, 'Deny default for mcp tools in Windows').click();
        await button(mcpRules, 'Operating system for pattern 1 for MCP tools: Windows').click();
        await page.getByRole('menuitemradio', { name: 'All OS', exact: true }).click();
        await expect(button(mcp, 'Deny default for mcp tools in Windows')).toHaveAttribute(
          'aria-pressed',
          'true'
        );
        await button(mcp, 'Remove default for mcp tools in Windows').press('Enter');
        await expect(mcp.getByText('All MCP tools (Windows)', { exact: true })).toHaveCount(0);
        await expect(operatingSystem).toBeFocused();

        await operatingSystem.click();
        await page.getByRole('option', { name: 'All OS', exact: true }).click();
        await expect(textbox(mcpRules, 'Pattern 3 for MCP tools')).toHaveValue('windows_*');
        await button(mcpRules, 'Operating system for pattern 3 for MCP tools: All OS').click();
        await page.getByRole('menuitemradio', { name: 'Windows', exact: true }).click();
        await expect(mcp.getByText('All MCP tools (Windows)', { exact: true })).toBeVisible();
        await expect(textbox(mcpRules, 'Pattern 3 for MCP tools')).toHaveValue('windows_*');

        await operatingSystem.click();
        await page.getByRole('option', { name: 'Linux', exact: true }).click();
        await button(custom, 'Add rule').click();
        await textbox(customRules, 'Pattern 1 for Custom tools').fill('temporary_*');
        await expect(custom.getByText('All custom tools (Linux)', { exact: true })).toBeVisible();
        await button(customRules, 'Delete pattern 1 for Custom tools').click();
        await expect(button(custom, 'Ask default for custom tools in Linux')).toHaveAttribute(
          'aria-pressed',
          'true'
        );
        await button(custom, 'Remove default for custom tools in Linux').press('Space');
        await expect(custom.getByText('All custom tools (Linux)', { exact: true })).toHaveCount(0);
        await expect(operatingSystem).toBeFocused();
        await operatingSystem.click();
        await page.getByRole('option', { name: 'All OS', exact: true }).click();
        await expect(textbox(mcpRules, 'Pattern 1 for MCP tools')).toHaveValue('catalog_*');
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
            tools: expectedCurrentDocument.tools,
            unrestricted_mode: expectedCurrentDocument.unrestricted_mode,
            shell: expectedCurrentDocument.shell,
            mcp_tools: expectedCurrentDocument.mcp_tools,
            custom_tools: expectedCurrentDocument.custom_tools,
          },
          {
            schema_version: 2,
            shell: stagedDocument.shell,
            mcp_tools: stagedDocument.mcp_tools,
            custom_tools: stagedDocument.custom_tools,
          },
        ];
        const expectedLinux = [
          ...expectedBase,
          {
            schema_version: 2,
            tools: expectedCurrentDocument.by_os.linux.tools,
            shell: expectedCurrentDocument.by_os.linux.shell,
          },
        ];
        const expectedWindows = [
          ...expectedBase,
          { schema_version: 2, tools: expectedCurrentDocument.by_os.windows.tools },
          {
            schema_version: 2,
            mcp_tools: stagedDocument.by_os.windows.mcp_tools,
          },
        ];
        const expectV2Response = async (response: Response, layers: unknown[]) => {
          const etag = expectPolicyResponseHeaders(response);
          const body = await response.json();
          NamedMemberPermissionPolicyV2Schema.parse(body);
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
    'guards tool limits and clears shell move errors after filter changes',
    { tag: '@permission-policy-write' },
    async ({ page, permissionFixture }) => {
      permissionPolicyTest.setTimeout(120_000);
      const { admin, managed } = permissionFixture;
      await openAs(page, admin.email, groupsPath(managed));
      const editor = await openPolicyCreator(page, 'agent_permissions');
      const json = await openPolicyJson(editor);
      const shellBlock = {
        allowed_shells: ['bash', 'powershell', 'zsh'],
        fallback: 'ask',
      };
      const customTools = (count: number) =>
        Object.fromEntries(
          Array.from({ length: count }, (_, index) => [`custom_${index}`, 'deny'])
        );
      const linuxRules = Array.from({ length: 100 }, (_, index) => ({
        pattern: `linux-${index}`,
        action: 'deny',
      }));
      const sourceRule = { pattern: 'source *', action: 'ask' };
      await json.fill(
        JSON.stringify({
          tools: {
            external_directory: { rules: [sourceRule] },
            ...customTools(99),
          },
          shell: { ...shellBlock, rules: [sourceRule] },
          by_os: {
            linux: {
              tools: customTools(100),
              shell: { ...shellBlock, rules: linuxRules },
            },
          },
        })
      );
      await editor.getByRole('tab', { name: 'Built-in & Shell', exact: true }).click();
      const builtIn = editor.getByRole('tabpanel', { name: 'Built-in & Shell' });
      const readRegion = builtIn.getByRole('region', { name: 'Read' });
      await expect(button(readRegion, 'Add path')).toBeDisabled();
      await expect(button(readRegion, 'Ask default for Read')).toBeDisabled();
      const shellTable = builtIn.getByRole('table', { name: 'Shell commands rules', exact: true });
      await button(shellTable, 'Operating system for pattern 1 for Shell commands: All OS').click();
      await page.getByRole('menuitemradio', { name: 'Linux', exact: true }).click();
      await expect(editor.getByRole('alert')).toHaveText(
        'Moving this rule would exceed the permissions limit for Linux.'
      );
      const operatingSystem = builtIn.getByLabel('Operating system', { exact: true });
      await operatingSystem.click();
      await page.getByRole('option', { name: 'macOS', exact: true }).click();
      await expect(editor.getByRole('alert')).toHaveCount(0);
      await expect(operatingSystem).toContainText('macOS');
      await button(editor, 'Ask default for External Directory').click();
      const externalTable = editor.getByRole('table', { name: 'External Directory rules' });
      await button(editor.getByRole('region', { name: 'External Directory' }), 'Add path').click();
      const externalPattern = externalTable.getByRole('textbox', {
        name: 'Pattern 1 for External Directory',
      });
      await externalPattern.fill('source *');
      await button(
        externalTable,
        'Operating system for pattern 1 for External Directory: macOS'
      ).click();
      await page.getByRole('menuitemradio', { name: 'Linux', exact: true }).click();
      await expect(editor.getByRole('alert')).toHaveText(
        'Moving this rule would exceed the permissions limit for Linux.'
      );
    }
  );

  permissionPolicyTest.describe('touch permission rules', () => {
    permissionPolicyTest(
      'reorders shell commands by touch and restores the order when the gesture is canceled',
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
          await openAs(page, admin.email, groupsPath(managed));
          const editor = await openPolicyCreator(page, 'agent_permissions');
          const markdown = { pattern: '*.md', action: 'deny' };
          const wildcard = { pattern: '*', action: 'ask' };
          const json = await openPolicyJson(editor);
          await json.fill(
            JSON.stringify({
              custom_tools: { fallback: 'ask', rules: [wildcard, markdown] },
              shell: {
                allowed_shells: ['bash', 'powershell', 'zsh'],
                fallback: 'ask',
                rules: [wildcard, markdown],
              },
            })
          );
          await editor.getByRole('tab', { name: 'Built-in & Shell', exact: true }).click();
          const table = editor.getByRole('table', { name: 'Shell commands rules' });
          const firstPath = table.getByRole('textbox', {
            name: 'Pattern 1 for Shell commands',
          });
          const handle = button(table, 'Reorder pattern 2 for Shell commands');
          const overlay = page.locator('[data-rule-drag-overlay]');
          await handle.scrollIntoViewIfNeeded();
          await expect(handle).toBeInViewport();
          await expect(handle).toHaveCSS('opacity', '1');
          await handle.click();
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
              JSON.parse(await (await openPolicyJson(editor)).inputValue()).shell.rules
            ).toEqual([markdown, wildcard]);
            await editor.getByRole('tab', { name: 'MCP & Custom' }).click();
            const custom = editor.getByRole('table', { name: 'Custom tools rules' });
            const customHandle = button(custom, 'Reorder pattern 2 for Custom tools');
            await customHandle.scrollIntoViewIfNeeded();
            await expect(customHandle).toBeInViewport({ ratio: 1 });
            const touchStart = await customHandle.boundingBox();
            const touchEnd = await textbox(custom, 'Pattern 1 for Custom tools').boundingBox();
            if (!touchStart || !touchEnd) throw new Error('Missing custom rule touch target');
            const touchX = touchStart.x + touchStart.width / 2;
            await session.send('Input.dispatchTouchEvent', {
              type: 'touchStart',
              touchPoints: [{ x: touchX, y: touchStart.y + touchStart.height / 2 }],
            });
            await session.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x: touchX, y: touchEnd.y + touchEnd.height / 2 }],
            });
            await expect(overlay).toContainText('*.md');
            await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            expect(
              JSON.parse(await (await openPolicyJson(editor)).inputValue()).custom_tools.rules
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
    async ({ page, permissionFixture }) => {
      permissionPolicyTest.setTimeout(90_000);
      const { owner, managed } = permissionFixture;
      await openAs(page, owner.email, groupsPath(managed));
      const editor = await openPolicyCreator(page, 'agent_permissions');
      const json = await openPolicyJson(editor);
      const original = await json.inputValue();
      const builtInTab = editor.getByRole('tab', { name: 'Built-in & Shell', exact: true });
      const jsonTab = editor.getByRole('tab', { name: 'JSON', exact: true });
      await builtInTab.click();
      const importButton = button(editor, 'Import permissions');
      const dialog = page.getByRole('dialog', { name: 'Paste from clipboard' });
      const text = dialog.getByRole('textbox', { name: 'Kilo configuration' });
      const submit = button(dialog, 'Import');
      const openPaste = async () => {
        await builtInTab.click();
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
      await jsonTab.click();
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
      const reviewHeading = editor.getByRole('heading', { name: 'Import into All OS' });
      await expect(reviewHeading).toBeFocused();
      await jsonTab.click();
      await expect(json).toHaveValue(original);
      await builtInTab.click();
      await expect(reviewHeading).toBeVisible();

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
      await jsonTab.click();
      expect(JSON.parse(await json.inputValue())).toEqual({
        ...originalDocument,
        by_os: { ...originalDocument.by_os, windows: { tools: { glob: 'deny' } } },
      });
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

      await openAs(page, admin.email, groupsPath(managed));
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
        await openAs(readOnlyPage, billingManager.email, groupsPath(managed));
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
      await selectGroupPolicy(page, 'Model access', 'No additional access');
      await saveGroup(page);
      await expect(button(page, 'Model access policy: No additional access')).toBeVisible();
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

      await openAs(page, admin.email, managedPath);
      await expect(page.getByText('No policies yet', { exact: true })).toBeVisible();
      await expect(button(page, 'Manage policies')).toHaveCount(0);
      await expect(page.getByRole('textbox', { name: 'Search groups' })).toHaveCount(0);
      await expectSupportNotice(page);
      const desktopViewport = page.viewportSize();
      if (!desktopViewport) throw new Error('Expected a browser viewport');
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(supportNotice(page)).toBeInViewport({ ratio: 1 });
      await page.setViewportSize(desktopViewport);
      await capture(page, testInfo, 'permission-policy-support-notice-page', false);

      await permissionPolicyTest.step(
        'Use JSON tools and reject invalid JSON without creating a policy',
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
          const guidance = drawer.getByRole('region', {
            name: 'How organization permissions combine',
          });
          await expect(guidance).toBeVisible();
          await expect(guidance).toContainText(
            'Allow only means the organization does not restrict the action. It does not force execution: local, MDM, sandbox, hard-agent or another managed layer may still ask or deny.'
          );
          await expect(guidance).toContainText(
            'All OS is the baseline. Matching Linux, macOS or Windows rules are added to it. An OS-specific Allow cannot relax an All OS Ask or Deny.'
          );
          await drawer.getByRole('tab', { name: 'MCP & Custom', exact: true }).click();
          await expect(guidance).toBeVisible();
          await expect(drawer.getByRole('region', { name: 'MCP tools' })).toBeVisible();
          await drawer.getByRole('tab', { name: 'Built-in & Shell', exact: true }).click();
          await name.fill('Invalid draft');
          const json = await openPolicyJson(drawer);
          await expect(
            drawer.getByText(
              'Paste or upload raw policy JSON here. It will be validated before you save the policy or return to the visual editor.',
              { exact: false }
            )
          ).toBeVisible();

          await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
          await button(drawer, 'Copy policy JSON').click();
          await expect(button(drawer, 'Policy JSON copied')).toBeVisible();
          await expect
            .poll(() => page.evaluate(() => navigator.clipboard.readText()))
            .toBe(JSON.stringify(defaultAgentPermissions, null, 2));

          await drawer.getByRole('button', { name: 'View a sample policy', exact: true }).click();
          const sampleDialog = page.getByRole('dialog', {
            name: 'Sample Agent permissions policy',
          });
          await expect(sampleDialog).toBeVisible();
          await expect(drawer).toBeVisible();
          await expect(sampleDialog).toContainText(
            'This example demonstrates built-in tools, shell commands, MCP tools, custom tools, and OS-specific policy layers.'
          );
          const [sampleZIndex, drawerZIndex] = await Promise.all([
            sampleDialog.evaluate(element => Number.parseInt(getComputedStyle(element).zIndex, 10)),
            drawer.evaluate(element => Number.parseInt(getComputedStyle(element).zIndex, 10)),
          ]);
          expect(sampleZIndex).toBeGreaterThan(drawerZIndex);
          await capture(page, testInfo, 'permission-policy-json-sample-dialog', false);
          const viewport = page.viewportSize();
          if (!viewport) throw new Error('Expected a browser viewport');
          await page.setViewportSize({ width: 844, height: 375 });
          await expect(button(sampleDialog, 'Copy policy JSON')).toBeInViewport({ ratio: 1 });
          await button(sampleDialog, 'Copy policy JSON').click();
          await expect(button(sampleDialog, 'Copied')).toBeVisible();
          await expect
            .poll(() => page.evaluate(() => navigator.clipboard.readText()))
            .toContain('"github_*"');
          await button(sampleDialog, 'Close dialog').click();
          await expect(sampleDialog).toHaveCount(0);
          await page.setViewportSize(viewport);
          await expect(json).toBeVisible();

          await expect(button(drawer, 'Upload policy JSON')).toBeVisible();
          const fileChooserPromise = page.waitForEvent('filechooser');
          await button(drawer, 'Upload policy JSON').click();
          const fileChooser = await fileChooserPromise;
          await fileChooser.setFiles({
            name: 'invalid-policy.json',
            mimeType: 'application/json',
            buffer: Buffer.from('{"tools":'),
          });
          await expect(json).toHaveValue('{"tools":');
          await expect(drawer.getByRole('alert')).toHaveText(/Invalid JSON/);
          const upload = drawer.locator('input[type="file"][aria-label="Upload policy JSON"]');
          await upload.setInputFiles({
            name: 'valid-policy.json',
            mimeType: 'application/json',
            buffer: Buffer.from(JSON.stringify(browserDocument, null, 2)),
          });
          await expect(json).toHaveValue(JSON.stringify(browserDocument, null, 2));
          await expect(drawer.getByRole('alert')).toHaveCount(0);

          await json.fill('{"tools":{"browser_open":"ask",}}');
          await button(drawer, 'Create policy').click();
          await expect(drawer.getByRole('alert')).toHaveText(/Invalid JSON/);

          await json.fill('{"tools":{"browser_open":"ask","browser_open":"deny"}}');
          await button(drawer, 'Create policy').click();
          await expect(drawer.getByRole('alert')).toHaveText(/Duplicate JSON object key/);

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
            await expectSupportNotice(drawer);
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
          await expectSupportNotice(activeDrawer(page));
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
          await expect(drawer).toContainText('Cloud-resolved policy input to Core');
          await expect(drawer).toContainText('not a final runtime command decision');
          await expect(drawer).toContainText(
            'Local, MDM, sandbox and hard-agent restrictions are not represented'
          );
          await drawer.getByLabel('Member', { exact: true }).selectOption(member.id);
          const revision = await permissionFixture.readRevision();
          await expect(drawer.getByText(`Revision ${revision}`, { exact: true })).toBeVisible();
          await expectSupportNotice(drawer);
          await expect(drawer.getByText('Execution OS: All OS', { exact: true })).toBeVisible();
          await expectClientConfiguration(drawer, true);
          const sources = drawer.getByRole('region', { name: 'Policy sources' });
          await expect(sources).toContainText('Cloud-resolved input to Core');
          await expect(sources).toContainText('not a final runtime command decision');
          await expect(
            sources.getByRole('list', { name: 'Organization default policy sources' })
          ).toContainText(policyNames.browser);
          await expect(
            sources.getByRole('heading', { name: `Group: ${group.name}`, exact: true })
          ).toBeVisible();
          const groupSources = sources.getByRole('list', {
            name: `Group policy sources for ${group.name}`,
          });
          await expect(groupSources).toContainText(policyNames.groupAllow);
          await expect(groupSources).toContainText(policyNames.privacy);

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
          await expect(drawer.getByText('Execution OS: Windows', { exact: true })).toBeVisible();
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
            expect(omitted.body).not.toHaveProperty('sources');
            const memberResponseText = JSON.stringify(omitted.body);
            expect(memberResponseText).not.toContain(policyNames.browser);
            expect(memberResponseText).not.toContain(policyNames.groupAllow);
            expect(memberResponseText).not.toContain(policyNames.privacy);
            expect(memberResponseText).not.toContain(group.name);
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
          await expectSupportNotice(drawer);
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
          await expect(supportNotice(page)).toHaveCount(0);

          const drawer = activeDrawer(page);
          for (const action of ['Create group', `Edit ${disabledGroup.name}`]) {
            await button(page, action).click();
            await expect(drawer.getByRole('combobox')).toHaveCount(1);
            await expect(drawer.getByRole('combobox', { name: 'Model access' })).toBeVisible();
            await expect(drawer.getByRole('alert')).toHaveCount(0);
            await expect(supportNotice(drawer)).toHaveCount(0);
            await closeDrawer(page);
          }

          await modelAccess.click();
          await expect(
            drawer.getByRole('heading', { name: 'Default policies', exact: true })
          ).toBeVisible();
          await expect(supportNotice(drawer)).toHaveCount(0);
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
