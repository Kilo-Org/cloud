import { expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { createDrizzleClient } from '@kilocode/db/client';
import { kilocode_users } from '@kilocode/db/schema';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { eq } from 'drizzle-orm';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import pg from 'pg';
import { migrateKFactoryDatabase } from '../../src/lib/kfactory/migrate';
import {
  factoryDatabaseUrlFromPostgresUrl,
  kfactoryViewerPorts,
  kfactoryViewerPrimaryBaseUrl,
  kfactoryViewerTokenPath,
  requiredPostgresUrl,
} from './env';
import { createFakeOidcToken, startFakeBlobServer, type FakeBlobServer } from './fake-blob-server';
import { createUtsSessionCookies, type UtsSessionCookie } from '../uts/session';

export type ViewerOwner = {
  id: string;
  email: string;
  cookies: UtsSessionCookie[];
};

export type ViewerScenario = Awaited<ReturnType<typeof seedViewerScenario>>;

export const viewerText = {
  quickPromptV1: 'Quick prompt v1: adjust the single direct unit.',
  quickPromptV2: 'Quick prompt v2: ship the quick fix with verification.',
  quickPromptRefresh: 'Quick prompt refreshed after an API change.',
  quickUnitV1: 'Quick unit v1 description.',
  quickUnitV2: 'Quick unit v2 description with <b>literal text</b>.',
  quickChecklist: 'Verify the quick fix <script>window.__kf_xss=1</script>',
  quickConfigPromptV2: 'Updated quick orchestrator prompt v2.',
  featurePromptV1: 'Feature prompt v1: plan the milestones and branches.',
  featurePromptV2:
    'Organization permission policy\nVerify branch readiness <script>window.__kf_xss=2</script>.',
  featureDocV1: '# Feature PRD v1\n\nOriginal private document body.',
  featureDocV2: '# Feature PRD v2\n\nCurrent document body with <img src=x onerror=alert(1)>.',
  handoffSummaryV1: 'Handoff summary v1: intermediate contract.',
  handoffNotesV1: 'Handoff notes v1: pin publication one.',
  handoffSummaryV2: 'Handoff summary v2: final implementation handoff.',
  handoffNotesV2: 'Handoff notes v2: final review notes.',
  questionBody: 'Question: does unit B consume the PRD v2?',
  replyBody: 'Reply: yes, unit B consumes the latest publication.',
  openQuestionBody: 'Open question: which branch should D validate?',
  contractDoc: '# Launch contract\n\nAccepted contract for the permission policy decision.',
} as const;

const viewerFeatureWorkflow = {
  schemaVersion: 1,
  decompositionStrategy: 'milestone_groups',
  consumerChangePolicy: 'notify',
  documentRoles: ['contract'],
  contextSelectors: [],
  taskMachine: {
    name: 'viewer-task',
    version: 1,
    states: ['open', 'done'],
    initial: 'open',
    terminal: ['done'],
    conditions: [{ id: 'launch-decision', implementation: 'manual:assertion', bindings: {} }],
    transitions: [
      {
        id: 'complete',
        from: 'open',
        to: 'done',
        conditions: ['launch-decision'],
        priority: 1,
      },
    ],
  },
  unitMachine: {
    name: 'viewer-unit',
    version: 1,
    states: ['pending', 'in-progress', 'done'],
    initial: 'pending',
    terminal: ['done'],
    conditions: [],
    transitions: [
      { id: 'start', from: 'pending', to: 'in-progress', conditions: [], priority: 1 },
      { id: 'complete', from: 'in-progress', to: 'done', conditions: [], priority: 1 },
    ],
  },
} as const;

export async function setupViewerStorage(): Promise<FakeBlobServer> {
  const postgresUrl = requiredPostgresUrl();
  const factoryUrl = factoryDatabaseUrlFromPostgresUrl(postgresUrl);
  const client = new pg.Client({ connectionString: postgresUrl });
  await client.connect();
  try {
    const existing = await client.query("select 1 from pg_database where datname = 'factory'");
    if ((existing.rowCount ?? 0) === 0) {
      await client.query('create database factory');
    }
  } finally {
    await client.end();
  }
  await migrateKFactoryDatabase(factoryUrl);

  const token = createFakeOidcToken();
  mkdirSync(dirname(kfactoryViewerTokenPath), { recursive: true });
  writeFileSync(kfactoryViewerTokenPath, token, 'utf8');
  return await startFakeBlobServer(kfactoryViewerPorts().blob, token);
}

export type ViewerDb = ReturnType<typeof createDrizzleClient>['db'];

export function createViewerDb(): { db: ViewerDb; close: () => Promise<void> } {
  const { db, pool } = createDrizzleClient({
    connectionString: requiredPostgresUrl(),
    poolConfig: { max: 2, connectionTimeoutMillis: 10_000, statement_timeout: 10_000 },
  });
  return { db, close: async () => void (await pool.end()) };
}

export async function createViewerOwner(
  db: ViewerDb,
  label: string,
  options: { isAdmin?: boolean } = {}
): Promise<ViewerOwner> {
  const id = `kfactory-viewer-${label}-${randomUUID()}`;
  const email = `${id}@admin.example.com`;
  const pepper = randomUUID();
  await db.insert(kilocode_users).values({
    id,
    google_user_email: email,
    google_user_name: `KFactory Viewer ${label}`,
    google_user_image_url: '',
    hosted_domain: hosted_domain_specials.fake_devonly,
    stripe_customer_id: `cus_${id}`,
    completed_welcome_form: true,
    customer_source: 'Playwright',
    has_validation_stytch: true,
    is_admin: options.isAdmin ?? true,
    can_access_factory: true,
    web_session_pepper: pepper,
  });
  return { id, email, cookies: await createUtsSessionCookies(db, id, pepper) };
}

export function storageStateFor(owner: ViewerOwner) {
  return { cookies: owner.cookies, origins: [] };
}

export async function setFactoryPermission(db: ViewerDb, ownerId: string, allowed: boolean) {
  await db
    .update(kilocode_users)
    .set({ can_access_factory: allowed })
    .where(eq(kilocode_users.id, ownerId));
}

export async function apiCall<T = Record<string, unknown>>(
  api: APIRequestContext,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {}
): Promise<T> {
  const headers: Record<string, string> = {
    Origin: kfactoryViewerPrimaryBaseUrl(),
    ...extraHeaders,
  };
  if (method !== 'GET') {
    headers['Idempotency-Key'] = randomUUID();
    headers['Content-Type'] = 'application/json';
  }
  const response = await api.fetch(path, {
    method,
    headers,
    ...(body !== undefined ? { data: body } : {}),
  });
  const text = await response.text();
  if (!response.ok()) {
    throw new Error(`${method} ${path} failed with ${response.status()}: ${text}`);
  }
  return (text.length > 0 ? JSON.parse(text) : null) as T;
}

type Summary = {
  id: string;
  version: number;
  currentRevisionId: string;
};

type TaskSummary = Summary;
type DocumentSummary = {
  id: string;
  version: number;
  currentRevision: { id: string; version: number };
};
type HandoffSummaryResponse = {
  id: string;
  version: number;
  currentRevision: { id: string };
};

export async function seedViewerScenario(api: APIRequestContext) {
  const quickConfiguration = await apiCall<Summary>(
    api,
    'POST',
    '/api/kfactory/configurations',
    {}
  );
  const quickConfigurationRevisionV1 = await apiCall<{ id: string; prompt: string }>(
    api,
    'GET',
    `/api/kfactory/configurations/${quickConfiguration.id}/revisions/${quickConfiguration.currentRevisionId}`
  );
  const quickConfigurationV2 = await apiCall<Summary>(
    api,
    'PATCH',
    `/api/kfactory/configurations/${quickConfiguration.id}`,
    {
      expectedVersion: 1,
      prompt: viewerText.quickConfigPromptV2,
    }
  );

  const featureConfiguration = await apiCall<Summary>(api, 'POST', '/api/kfactory/configurations', {
    workflow: viewerFeatureWorkflow,
  });

  const quickTaskV1 = await apiCall<TaskSummary>(api, 'POST', '/api/kfactory/tasks', {
    configurationId: quickConfiguration.id,
    configurationRevisionId: quickConfiguration.currentRevisionId,
    prompt: viewerText.quickPromptV1,
    units: [{ id: 'only', description: viewerText.quickUnitV1 }],
  });
  const quickTaskV2 = await apiCall<TaskSummary>(
    api,
    'PATCH',
    `/api/kfactory/tasks/${quickTaskV1.id}`,
    {
      expectedVersion: 1,
      prompt: viewerText.quickPromptV2,
      units: [
        {
          id: 'only',
          description: viewerText.quickUnitV2,
          checklist: [{ id: 'check-1', label: viewerText.quickChecklist, done: false }],
        },
      ],
    }
  );

  const featureTaskV1 = await apiCall<TaskSummary>(api, 'POST', '/api/kfactory/tasks', {
    configurationId: featureConfiguration.id,
    configurationRevisionId: featureConfiguration.currentRevisionId,
    prompt: viewerText.featurePromptV1,
    milestones: [
      {
        id: 'foundation',
        plan: 'Implement the foundation unit.',
        exitCriteria: 'Foundation exits when the API round-trips.',
      },
      { id: 'proof', outline: true },
    ],
    units: [
      { id: 'A', milestoneId: 'foundation', description: 'Implement the task store.' },
      {
        id: 'B',
        milestoneId: 'foundation',
        description: 'Implement task reads.',
        conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
      },
      {
        id: 'C',
        milestoneId: 'foundation',
        description: 'Implement task edits.',
        conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
      },
      {
        id: 'D',
        milestoneId: 'proof',
        description: 'Verify both branches together.',
        conditions: [
          { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
          { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
        ],
      },
    ],
  });
  const featureTaskV2 = await apiCall<TaskSummary>(
    api,
    'PATCH',
    `/api/kfactory/tasks/${featureTaskV1.id}`,
    {
      expectedVersion: 1,
      prompt: viewerText.featurePromptV2,
    }
  );

  const featureDocumentV1 = await apiCall<DocumentSummary>(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/documents`,
    {
      name: 'docs/prd.md',
      mediaType: 'text/markdown',
      content: viewerText.featureDocV1,
    }
  );
  const featureDocumentV2 = await apiCall<DocumentSummary>(
    api,
    'PATCH',
    `/api/kfactory/tasks/${featureTaskV1.id}/documents/${featureDocumentV1.id}`,
    {
      expectedVersion: 1,
      content: viewerText.featureDocV2,
    }
  );

  const filesPath = `/api/kfactory/tasks/${featureTaskV1.id}/documents`;
  const foundationFile = await apiCall<DocumentSummary>(api, 'POST', filesPath, {
    milestoneId: 'foundation',
    name: 'docs/prd.md',
    content: 'Foundation scope only',
  });
  for (const file of [
    { name: 'engineering-prd.md', content: 'Task scope only' },
    { name: 'implementation-timeline.md', content: 'Overall timeline' },
    { name: 'design/flows.txt', content: 'Flow map' },
    { milestoneId: 'foundation', name: 'validation.md', content: 'Check the foundation' },
    { milestoneId: 'proof', name: 'docs/prd.md', content: 'Proof scope only' },
    { unitId: 'D', name: 'evidence.txt', content: 'Unit D evidence' },
  ])
    await apiCall(api, 'POST', filesPath, file);

  const publicationV1 = await apiCall<{ id: string; version: number }>(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/artifacts`,
    {
      producerUnitId: 'A',
      documentRevisionId: featureDocumentV1.currentRevision.id,
    }
  );
  await apiCall(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/artifacts/${publicationV1.id}/consumers`,
    { consumerUnitId: 'B', expectedConsumptionVersion: 0 }
  );
  const publicationV2 = await apiCall<{ id: string; version: number }>(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/artifacts`,
    {
      producerUnitId: 'A',
      documentRevisionId: featureDocumentV2.currentRevision.id,
    }
  );
  await apiCall(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/artifacts/${publicationV2.id}/accept`,
    { expectedVersion: 0 }
  );

  const contractDocument = await apiCall<DocumentSummary>(api, 'POST', filesPath, {
    name: 'contracts/launch.md',
    role: 'contract',
    content: viewerText.contractDoc,
  });
  const contractPublication = await apiCall<{ id: string; version: number }>(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/artifacts`,
    {
      producerUnitId: 'A',
      documentRevisionId: contractDocument.currentRevision.id,
    }
  );
  await apiCall(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/artifacts/${contractPublication.id}/accept`,
    { expectedVersion: 0 }
  );

  const handoffV1 = await apiCall<HandoffSummaryResponse>(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/handoffs`,
    {
      unitId: 'A',
      expectedVersion: 0,
      kind: 'intermediate',
      summary: viewerText.handoffSummaryV1,
      notes: viewerText.handoffNotesV1,
      outputPublicationIds: [publicationV1.id],
      implementationRefs: [{ kind: 'branch', value: 'sf/kfactory-viewer-e2e' }],
    }
  );
  const handoffV2 = await apiCall<HandoffSummaryResponse>(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/handoffs`,
    {
      unitId: 'A',
      expectedVersion: 1,
      kind: 'final',
      summary: viewerText.handoffSummaryV2,
      notes: viewerText.handoffNotesV2,
      outputPublicationIds: [publicationV2.id],
      implementationRefs: [{ kind: 'branch', value: 'sf/kfactory-viewer-final' }],
    }
  );

  const question = await apiCall<{ id: string }>(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/messages`,
    {
      kind: 'question',
      sourceUnitId: 'A',
      targetUnitId: 'B',
      body: viewerText.questionBody,
    }
  );
  const reply = await apiCall<{ id: string }>(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/messages`,
    {
      kind: 'reply',
      replyToMessageId: question.id,
      sourceUnitId: 'B',
      targetUnitId: 'A',
      body: viewerText.replyBody,
    }
  );
  const openQuestion = await apiCall<{ id: string }>(
    api,
    'POST',
    `/api/kfactory/tasks/${featureTaskV1.id}/messages`,
    {
      kind: 'question',
      targetUnitId: 'A',
      body: viewerText.openQuestionBody,
    }
  );
  for (let index = 1; index <= 10; index += 1) {
    await apiCall(api, 'POST', `/api/kfactory/tasks/${featureTaskV1.id}/messages`, {
      kind: 'update',
      body: `Update ${index}: progress recorded for the second journal page.`,
    });
  }

  const taskBeforeAssertion = await apiCall<{ version: number }>(
    api,
    'GET',
    `/api/kfactory/tasks/${featureTaskV1.id}`
  );
  const assertion = await apiCall<{
    id: string;
    createdAt: string;
    simulation: { environment: string; build: string } | null;
  }>(api, 'POST', `/api/kfactory/tasks/${featureTaskV1.id}/assertions`, {
    target: { kind: 'task' },
    conditionId: 'launch-decision',
    asserted: true,
    expectedVersion: taskBeforeAssertion.version,
    expectedAssertionVersion: 0,
    simulation: {
      contractPublicationId: contractPublication.id,
      environment: 'viewer-sim',
      build: 'viewer-build-1',
    },
  });

  return {
    quickConfiguration,
    quickConfigurationRevisionV1,
    quickConfigurationV2,
    featureConfiguration,
    quickTaskV1,
    quickTaskV2,
    featureTaskV1,
    featureTaskV2,
    featureDocumentV1,
    featureDocumentV2,
    foundationFile,
    publicationV1,
    publicationV2,
    contractDocument,
    contractPublication,
    assertion,
    handoffV1,
    handoffV2,
    question,
    reply,
    openQuestion,
  };
}

export async function readViewerStateSnapshot(api: APIRequestContext, scenario: ViewerScenario) {
  const quickTask = await apiCall<Record<string, unknown>>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.quickTaskV1.id}`
  );
  const featureTask = await apiCall<Record<string, unknown>>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.featureTaskV1.id}`
  );
  const document = await apiCall<Record<string, unknown>>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.featureTaskV1.id}/documents/${scenario.featureDocumentV1.id}`
  );
  const journal = await apiCall<{ entries: unknown[] }>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.featureTaskV1.id}/journal?limit=100`
  );
  const artifacts = await apiCall<{ artifacts: unknown[] }>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.featureTaskV1.id}/artifacts?limit=100`
  );
  const handoffs = await apiCall<{ handoffs: unknown[] }>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.featureTaskV1.id}/handoffs?limit=100`
  );
  const transitions = await apiCall<Record<string, unknown>>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.featureTaskV1.id}/transitions`
  );
  const messages = await apiCall<{ messages: unknown[] }>(
    api,
    'GET',
    `/api/kfactory/tasks/${scenario.featureTaskV1.id}/messages?limit=100`
  );
  const quickConfiguration = await apiCall<Record<string, unknown>>(
    api,
    'GET',
    `/api/kfactory/configurations/${scenario.quickConfiguration.id}`
  );
  return {
    quickTask,
    featureTask,
    document,
    journal: journal.entries,
    artifacts: artifacts.artifacts,
    handoffs: handoffs.handoffs,
    messages: messages.messages,
    transitions,
    quickConfiguration,
  };
}

export function trackKFactoryApiWrites(context: BrowserContext): string[] {
  const requests: string[] = [];
  context.on('request', request => {
    if (request.url().includes('/api/kfactory/')) {
      requests.push(`${request.method()} ${request.url()}`);
    }
  });
  return requests;
}

export function isUiAccessUrl(url: string) {
  try {
    return decodeURIComponent(url).includes('kfactory.uiAccess');
  } catch {
    return url.includes('kfactory.uiAccess');
  }
}

export async function openAccountMenu(page: Page, email: string) {
  const trigger = page.getByRole('button').filter({ hasText: email }).first();
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await trigger.click();
  await expect(page.getByRole('menu')).toBeVisible();
}

export function kfactorySidebarLink(page: Page) {
  return page
    .locator('[data-sidebar="sidebar"]:visible')
    .getByRole('link', { name: 'KFactory', exact: true });
}

export async function expectKFactorySidebarItem(page: Page, expectedHref: string) {
  const link = kfactorySidebarLink(page);
  await expect(link).toHaveCount(1);
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', expectedHref);
  const titles = await page
    .locator('[data-sidebar="sidebar"]:visible [data-sidebar="menu-button"]')
    .allTextContents();
  const cloudAgentIndex = titles.findIndex(title => title.trim() === 'Cloud Agent');
  const kfactoryIndex = titles.findIndex(title => title.trim() === 'KFactory');
  expect(cloudAgentIndex).toBeGreaterThanOrEqual(0);
  expect(kfactoryIndex).toBe(cloudAgentIndex + 1);
}

export async function gotoHydratedAppPage(page: Page, url: string) {
  const uiAccess = page.waitForResponse(response => isUiAccessUrl(response.url()), {
    timeout: 180_000,
  });
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  await uiAccess;
  return response;
}

export async function reloadHydratedAppPage(page: Page) {
  const uiAccess = page.waitForResponse(response => isUiAccessUrl(response.url()), {
    timeout: 180_000,
  });
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 120_000 });
  await uiAccess;
}

export async function captureViewerScreenshot(page: Page, path: string) {
  await page.evaluate(() => {
    document.querySelectorAll('nextjs-portal').forEach(node => node.remove());
  });
  await page.screenshot({ path, animations: 'disabled' });
}

export async function expectOrdinaryCloudPage(page: Page, baseUrl = '') {
  const response = await gotoHydratedAppPage(page, `${baseUrl}/profile`);
  expect(response?.status()).toBe(200);
  await expect(page.locator('header').first()).toContainText('Profile', {
    timeout: 30_000,
  });
  await expect(page.locator('main')).not.toBeEmpty();
}

export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts?.ready);
  const readOverflow = () =>
    page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
  await expect
    .poll(readOverflow, { timeout: 5_000, message: 'page overflows horizontally' })
    .toBeLessThanOrEqual(1);
}
