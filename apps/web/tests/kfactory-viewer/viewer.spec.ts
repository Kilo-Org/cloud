import { test, expect, devices, type APIRequest, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { kfactoryViewerPrimaryBaseUrl } from './env';
import { organizations, organization_memberships } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import {
  apiCall,
  captureViewerScreenshot,
  createViewerDb,
  createViewerOwner,
  expectKFactorySidebarItem,
  expectNoHorizontalOverflow,
  expectOrdinaryCloudPage,
  gotoHydratedAppPage,
  kfactorySidebarLink,
  openAccountMenu,
  readViewerStateSnapshot,
  reloadHydratedAppPage,
  seedViewerScenario,
  setFactoryPermission,
  setupViewerStorage,
  storageStateFor,
  trackKFactoryApiWrites,
  viewerText,
  isUiAccessUrl,
  type ViewerOwner,
  type ViewerScenario,
} from './fixture';
import type { FakeBlobServer } from './fake-blob-server';

const screenshotDir =
  process.env.KFACTORY_VIEWER_SCREENSHOT_DIR ??
  join('test-results', 'kfactory-viewer', 'screenshots');
const desktopViewport = { width: 1280, height: 900 };

let blobServer: FakeBlobServer;
let owner: ViewerOwner;
let scenario: ViewerScenario;

async function newRequestContextFor(
  requestFactory: APIRequest,
  ownerToUse: ViewerOwner,
  baseURL = kfactoryViewerPrimaryBaseUrl()
) {
  return await requestFactory.newContext({
    baseURL,
    storageState: storageStateFor(ownerToUse),
  });
}

function rowWithText(root: Page | Locator, text: string): Locator {
  return root.locator('tr').filter({ hasText: text }).first();
}

async function openSection(page: Page, name: string) {
  await expect(page.locator('header').first()).toContainText('KFactory');
  await page
    .locator('summary')
    .filter({ hasText: new RegExp(`^${name}`) })
    .click();
}

async function browsePriorDocument(page: Page) {
  await page.getByRole('link', { name: 'Open folder docs' }).click();
  await page.getByRole('link', { name: 'Open file prd.md' }).click();
  await expect(page).toHaveURL(new RegExp(`document=${scenario.featureDocumentV1.id}`));
  await expect(page.getByLabel('Document content')).toHaveText(viewerText.featureDocV2);
  await page.getByText('Version history', { exact: true }).click();
  await page.getByRole('link', { name: 'Inspect document version 1' }).click();
  await expect(page).toHaveURL(
    new RegExp(`documentRevision=${scenario.featureDocumentV1.currentRevision.id}`)
  );
  await expect(page.getByLabel('Document content')).toHaveText(viewerText.featureDocV1);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  mkdirSync(screenshotDir, { recursive: true });
  blobServer = await setupViewerStorage();
  const { db, close } = createViewerDb();
  try {
    owner = await createViewerOwner(db, 'desktop');
  } finally {
    await close();
  }
  const api = await newRequestContextFor(playwright.request, owner);
  try {
    scenario = await seedViewerScenario(api);
  } finally {
    await api.dispose();
  }
});

test.afterAll(async () => {
  await blobServer?.close();
});

test('desktop viewer browses both task shapes, old versions, readiness and journal without writes', async ({
  browser,
  playwright,
}) => {
  const api = await newRequestContextFor(playwright.request, owner);
  const before = await readViewerStateSnapshot(api, scenario);
  const context = await browser.newContext({
    baseURL: kfactoryViewerPrimaryBaseUrl(),
    storageState: storageStateFor(owner),
    viewport: desktopViewport,
  });
  const page = await context.newPage();
  const kfactoryRequests = trackKFactoryApiWrites(context);

  await gotoHydratedAppPage(page, '/kfactory');
  await expect(page.locator('header').first()).toContainText('KFactory');
  const tree = page.getByRole('navigation', { name: 'Task explorer' });
  await expect(tree.getByRole('link', { name: /Organization permission policy/ })).toBeVisible();
  await tree.getByRole('link', { name: /Quick prompt v2/ }).click();
  await expect(page).toHaveURL(new RegExp(`task=${scenario.quickTaskV1.id}`));
  await page.getByRole('tab', { name: /^Tasks/ }).click();
  await page.getByRole('list', { name: 'Work units' }).getByRole('link').click();
  const unit = page.getByRole('region', { name: 'Unit details' });
  await expect(unit).toContainText(viewerText.quickUnitV2);
  await expect(unit).toContainText(viewerText.quickChecklist);
  await openSection(page, 'Transition readiness and evidence');
  await expect(unit).toContainText('Ready transitions');
  await page.getByRole('link', { name: 'Close unit details' }).click();
  await openSection(page, 'Journal');
  await expect(page.getByRole('region', { name: 'Journal' })).toContainText('create_task');
  await openSection(page, 'Task details and prompt history');
  const planDetail = page.getByRole('region', { name: 'Task details' });
  await expect(planDetail).toContainText(scenario.quickTaskV1.id);
  await expect(planDetail).toContainText(scenario.quickTaskV2.currentRevisionId);
  const quickPromptVersions = page.getByRole('region', { name: 'Prompt versions' });
  await expect(quickPromptVersions).toContainText(scenario.quickTaskV1.currentRevisionId);
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.quickPromptV2);

  await rowWithText(quickPromptVersions, scenario.quickTaskV1.currentRevisionId)
    .getByRole('link', { name: /Inspect .*version/ })
    .click();
  await expect(page).toHaveURL(new RegExp(`revision=${scenario.quickTaskV1.currentRevisionId}`));
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.quickPromptV1);
  await expect(page.getByLabel('Task prompt')).not.toContainText(viewerText.quickPromptV2);
  await reloadHydratedAppPage(page);
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.quickPromptV1);
  const priorPromptSection = page.getByText('Selected prior prompt version').locator('..');
  await expect(priorPromptSection).toContainText(scenario.quickTaskV1.currentRevisionId);
  await priorPromptSection.scrollIntoViewIfNeeded();
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-quick-old-prompt.png'));

  await gotoHydratedAppPage(page, `/kfactory?task=${scenario.featureTaskV1.id}`);
  await expect(page.getByRole('link', { name: 'Open file engineering-prd.md' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open file validation.md' })).toHaveCount(0);
  await expect(page.getByRole('button').filter({ hasText: owner.email }).first()).toBeVisible();
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-task-files.png'));
  await openSection(page, 'Task details and prompt history');
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.featurePromptV2);
  expect(await page.evaluate(() => (window as { __kf_xss?: number }).__kf_xss)).toBeUndefined();
  await page.getByRole('tab', { name: /^Tasks/ }).click();
  await expect(page.getByRole('list', { name: 'Work units' }).getByRole('link')).toHaveCount(4);
  await expect(page.getByRole('tab', { name: /^Tasks/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel')).toHaveAttribute('aria-busy', 'false');
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-task-list.png'));
  await page.getByRole('tab', { name: 'Diagram' }).click();
  const diagram = page.getByRole('region', { name: 'Unit dependency diagram' });
  await expect(diagram.locator('path[data-from]')).toHaveCount(4);
  await expect(diagram.locator('path[data-from="B"][data-to="D"]')).toHaveCount(1);
  await expect(diagram.locator('[data-unit-id="A"]')).toContainText('Ready');
  await expect(page.locator('header').first()).toContainText('KFactory');
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-task-diagram.png'));
  await openSection(page, 'Task readiness and evidence');
  const taskReadiness = page.locator('details').filter({
    has: page.locator('summary', { hasText: 'Task readiness and evidence' }),
  });
  await expect(taskReadiness).toContainText(scenario.assertion.id);
  await expect(taskReadiness).toContainText('launch-decision');
  await expect(taskReadiness).toContainText('viewer-sim');
  await expect(taskReadiness).toContainText('viewer-build-1');
  await taskReadiness.getByText('launch-decision').first().scrollIntoViewIfNeeded();
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-task-readiness.png'));
  await expect(page.getByText('Waiting units')).toBeVisible();
  await expect(page.getByText(viewerText.featureDocV2)).toHaveCount(0);
  await openSection(page, 'Publications and consumer drift');
  await expect(page.getByRole('region', { name: 'Publications and consumer drift' })).toContainText(
    scenario.publicationV1.id
  );
  await expect(page.getByRole('region', { name: 'Publications and consumer drift' })).toContainText(
    scenario.publicationV2.id
  );
  await expect(page.getByRole('region', { name: 'Publications and consumer drift' })).toContainText(
    'accepted'
  );
  await expect(page.getByRole('region', { name: 'Publications and consumer drift' })).toContainText(
    'affected'
  );
  await expect(
    page.getByRole('region', { name: 'Publications and consumer drift' })
  ).not.toContainText('/api/kfactory/tasks/');

  await page.getByRole('tab', { name: 'Documents' }).click();
  await browsePriorDocument(page);
  await reloadHydratedAppPage(page);
  await expect(page.getByLabel('Document content')).toHaveText(viewerText.featureDocV1);
  await page.getByText('Version history', { exact: true }).click();
  await expect(page.getByRole('article', { name: 'Document detail' })).toContainText(
    scenario.featureDocumentV2.currentRevision.id
  );
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-feature-old-document.png'));

  await page.getByRole('tab', { name: /^Tasks/ }).click();
  await openSection(page, 'Handoffs');
  const handoffsRegion = page.getByRole('region', { name: 'Handoffs' });
  await handoffsRegion.getByRole('link', { name: 'Inspect handoff' }).click();
  await expect(handoffsRegion).toContainText(scenario.handoffV2.id);
  await expect(page.getByLabel('Handoff summary')).toContainText(viewerText.handoffSummaryV2);
  await rowWithText(handoffsRegion, scenario.handoffV1.currentRevision.id)
    .getByRole('link', { name: /Inspect .*version/ })
    .click();
  await expect(page.getByLabel('Handoff summary')).toContainText(viewerText.handoffSummaryV1);
  await expect(page.getByLabel('Handoff notes')).toContainText(viewerText.handoffNotesV1);
  await reloadHydratedAppPage(page);
  await expect(page.getByLabel('Handoff summary')).toContainText(viewerText.handoffSummaryV1);

  await openSection(page, 'Messages');
  const messagesRegion = page.getByRole('region', { name: 'Messages' });
  await rowWithText(messagesRegion, scenario.reply.id)
    .getByRole('link', { name: 'Inspect message' })
    .click();
  await expect(page.getByLabel('Message body')).toContainText(viewerText.replyBody);
  await expect(
    page.getByRole('link', { name: `Open parent message ${scenario.question.id}` })
  ).toBeVisible();
  await page.getByRole('term').filter({ hasText: 'Reply to' }).scrollIntoViewIfNeeded();
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-message-thread.png'));
  await expect(
    page.getByRole('link', { name: `Open related message ${scenario.question.id}` })
  ).toBeVisible();
  await page.getByRole('link', { name: `Open parent message ${scenario.question.id}` }).click();
  await expect(page.getByLabel('Message body')).toContainText(viewerText.questionBody);

  await gotoHydratedAppPage(page, `/kfactory?task=${scenario.featureTaskV1.id}&tab=execution`);
  await openSection(page, 'Messages');
  const messagesRegionAfterThread = page.getByRole('region', { name: 'Messages' });
  await messagesRegionAfterThread.getByRole('link', { name: 'Open questions' }).click();
  await expect(page).toHaveURL(/messagesView=open-questions/);
  await expect(messagesRegionAfterThread).toContainText(scenario.openQuestion.id);
  await expect(messagesRegionAfterThread).not.toContainText(scenario.question.id);
  await rowWithText(messagesRegionAfterThread, scenario.openQuestion.id)
    .getByRole('link', { name: 'Inspect message' })
    .click();
  await expect(page.getByLabel('Message body')).toContainText(viewerText.openQuestionBody);

  await gotoHydratedAppPage(page, `/kfactory?task=${scenario.featureTaskV1.id}&tab=execution`);
  await openSection(page, 'Journal');
  const journalRegion = page.getByRole('region', { name: 'Journal' });
  await expect(journalRegion).not.toContainText('create_task');
  await journalRegion.getByRole('link', { name: 'Next page' }).click();
  await expect(page).toHaveURL(/journalCursor=/);
  await expect(page.getByRole('region', { name: 'Journal' })).toContainText('create_task');
  await page
    .getByRole('region', { name: 'Journal' })
    .getByRole('link', { name: 'First page' })
    .click();
  await expect(page).not.toHaveURL(/journalCursor=/);
  await openSection(page, 'Journal');
  await expect(page.getByRole('region', { name: 'Journal' })).not.toContainText('create_task');

  await tree.getByRole('link', { name: 'Profiles' }).click();
  await rowWithText(page, scenario.quickConfiguration.id)
    .getByRole('link', { name: /Inspect profile/ })
    .click();
  const profileDetail = page.getByRole('region', { name: 'Profile detail' });
  await expect(page.getByLabel('Profile prompt')).toContainText(viewerText.quickConfigPromptV2);
  await rowWithText(profileDetail, scenario.quickConfigurationRevisionV1.id)
    .getByRole('link', { name: /Inspect .*version/ })
    .click();
  await expect(page.getByLabel('Profile prompt')).toContainText(
    scenario.quickConfigurationRevisionV1.prompt
  );
  await expect(page.getByLabel('Profile prompt')).not.toContainText(viewerText.quickConfigPromptV2);
  await reloadHydratedAppPage(page);
  await expect(page.getByLabel('Profile prompt')).toContainText(
    scenario.quickConfigurationRevisionV1.prompt
  );
  await profileDetail.scrollIntoViewIfNeeded();
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-profile-old-version.png'));

  await expect(
    page.locator('main form, main button[type="submit"], main input, main select, main textarea')
  ).toHaveCount(0);
  expect(kfactoryRequests).toEqual([]);

  const after = await readViewerStateSnapshot(api, scenario);
  expect(after).toEqual(before);

  await gotoHydratedAppPage(page, `/kfactory?task=${scenario.quickTaskV1.id}`);
  await openSection(page, 'Task details and prompt history');
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.quickPromptV2);
  const refreshed = await apiCall<{ currentRevisionId: string }>(
    api,
    'PATCH',
    `/api/kfactory/tasks/${scenario.quickTaskV1.id}`,
    {
      expectedVersion: scenario.quickTaskV2.version,
      prompt: viewerText.quickPromptRefresh,
    }
  );
  await page.getByRole('button', { name: 'Refresh' }).click();
  await openSection(page, 'Task details and prompt history');
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.quickPromptRefresh);
  await expect(page.getByRole('region', { name: 'Task details' })).toContainText(
    refreshed.currentRevisionId
  );
  expect(kfactoryRequests).toEqual([]);
  await context.close();
  await api.dispose();
});

test('milestones isolate files and units and identify dependencies across milestones', async ({
  browser,
}) => {
  const context = await browser.newContext({
    baseURL: kfactoryViewerPrimaryBaseUrl(),
    storageState: storageStateFor(owner),
    viewport: desktopViewport,
  });
  const page = await context.newPage();
  const tree = page.getByRole('navigation', { name: 'Task explorer' });
  const requests = trackKFactoryApiWrites(context);
  await gotoHydratedAppPage(page, `/kfactory?task=${scenario.featureTaskV1.id}`);
  await tree.getByRole('link', { name: 'foundation' }).click();
  await expect(page.getByRole('link', { name: 'Open file validation.md' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open file engineering-prd.md' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Open folder docs' }).click();
  await page.getByRole('link', { name: 'Open file prd.md' }).click();
  await expect(page.getByLabel('Document content')).toHaveText('Foundation scope only');
  await reloadHydratedAppPage(page);
  await expect(page.getByLabel('Document content')).toHaveText('Foundation scope only');
  await tree.getByRole('link', { name: 'proof' }).click();
  await expect(page.getByLabel('Document content')).toHaveCount(0);
  await page.getByRole('link', { name: 'Open folder docs' }).click();
  await page.getByRole('link', { name: 'Open file prd.md' }).click();
  await expect(page.getByLabel('Document content')).toHaveText('Proof scope only');
  await gotoHydratedAppPage(
    page,
    `/kfactory?task=${scenario.featureTaskV1.id}&milestone=proof&document=${scenario.foundationFile.id}`
  );
  await expect(
    page.getByText('The selected document is not available in this milestone.')
  ).toBeVisible();
  await expect(page.getByLabel('Document content')).toHaveCount(0);
  await page.getByRole('tab', { name: /^Tasks/ }).click();
  const units = page.getByRole('list', { name: 'Work units' });
  await expect(units.getByRole('link')).toHaveCount(1);
  await expect(units).toContainText('Verify both branches together.');
  await units.getByRole('link').click();
  await expect(page.getByRole('region', { name: 'Unit details' })).toContainText(
    'Waiting for B to reach done'
  );
  await page.getByRole('link', { name: 'Open file evidence.txt' }).click();
  await expect(page.getByLabel('Document content')).toHaveText('Unit D evidence');
  await page.getByRole('link', { name: 'Close unit details' }).click();
  await page.getByRole('tab', { name: 'Diagram' }).click();
  const graph = page.getByRole('region', { name: 'Unit dependency diagram' });
  await expect(graph.getByText('Outside milestone')).toHaveCount(2);
  await expect(graph.locator('path[data-to="D"]')).toHaveCount(2);
  await expect(graph.locator('[data-unit-id="A"]')).toHaveCount(0);
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-milestone-diagram.png'));
  await graph.locator('[data-unit-id="B"]').click();
  await expect(page.getByRole('region', { name: 'Unit details' })).toContainText(
    'Implement task reads.'
  );
  await tree.getByRole('link', { name: 'foundation' }).click();
  await expect(graph.locator('[data-unit-id]')).toHaveCount(3);
  await page.getByRole('tab', { name: /^Tasks/ }).click();
  await expect(units.getByRole('link')).toHaveCount(3);
  await expect(units).not.toContainText('Verify both branches together.');
  expect(requests).toEqual([]);
  await context.close();
});

test('mobile viewer selects plans and old versions without horizontal overflow', async ({
  browser,
  playwright,
}) => {
  const api = await newRequestContextFor(playwright.request, owner);
  const before = await readViewerStateSnapshot(api, scenario);
  const context = await browser.newContext({
    ...devices['iPhone 13'],
    baseURL: kfactoryViewerPrimaryBaseUrl(),
    storageState: storageStateFor(owner),
  });
  const page = await context.newPage();
  const kfactoryRequests = trackKFactoryApiWrites(context);

  await gotoHydratedAppPage(page, `/kfactory?task=${scenario.featureTaskV1.id}`);
  await page.locator('[data-sidebar="trigger"]').first().click();
  await expect(kfactorySidebarLink(page)).toBeVisible();
  await expect(kfactorySidebarLink(page)).toHaveAttribute('href', '/kfactory');
  await page.keyboard.press('Escape');
  await openSection(page, 'Task details and prompt history');
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.featurePromptV2);
  await expectNoHorizontalOverflow(page);

  await rowWithText(
    page.getByRole('region', { name: 'Prompt versions' }),
    scenario.featureTaskV1.currentRevisionId
  )
    .getByRole('link', { name: /Inspect .*version/ })
    .click();
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.featurePromptV1);
  await expectNoHorizontalOverflow(page);
  await page.getByRole('region', { name: 'Task details' }).scrollIntoViewIfNeeded();
  await captureViewerScreenshot(page, join(screenshotDir, 'mobile-feature-plan.png'));

  await page.getByRole('tab', { name: 'Documents' }).click();
  await browsePriorDocument(page);
  await expectNoHorizontalOverflow(page);

  await page.getByRole('tab', { name: /^Tasks/ }).click();
  await page.getByRole('tab', { name: 'Diagram' }).click();
  const graph = page.getByRole('region', { name: 'Unit dependency diagram' });
  await expect(graph).toBeVisible();
  await expect
    .poll(() => graph.evaluate(panel => panel.scrollWidth - panel.clientWidth))
    .toBeLessThanOrEqual(1);
  await expect(
    page
      .getByRole('navigation', { name: 'Task explorer' })
      .getByRole('link', { name: 'foundation' })
  ).toBeHidden();
  await expectNoHorizontalOverflow(page);
  await captureViewerScreenshot(page, join(screenshotDir, 'mobile-diagram.png'));
  await page.getByText('Browse tasks', { exact: true }).click();
  await expect(page.getByRole('link', { name: 'foundation' })).toBeVisible();
  await page.getByText('Browse tasks', { exact: true }).click();
  await openSection(page, 'Journal');
  await page
    .getByRole('region', { name: 'Journal' })
    .getByRole('link', { name: 'Next page' })
    .click();
  await expect(page.getByRole('region', { name: 'Journal' })).toContainText('create_task');
  await expectNoHorizontalOverflow(page);

  expect(kfactoryRequests).toEqual([]);
  const after = await readViewerStateSnapshot(api, scenario);
  expect(after).toEqual(before);
  await context.close();
  await api.dispose();
});

test('allowed account shows the KFactory navigation entry and opens the viewer', async ({
  browser,
}) => {
  const { db, close } = createViewerDb();
  let localOwner: ViewerOwner;
  try {
    localOwner = await createViewerOwner(db, 'navigation');
  } finally {
    await close();
  }
  const context = await browser.newContext({
    baseURL: kfactoryViewerPrimaryBaseUrl(),
    storageState: storageStateFor(localOwner),
    viewport: desktopViewport,
  });
  const page = await context.newPage();
  await expectOrdinaryCloudPage(page, kfactoryViewerPrimaryBaseUrl());
  await expectKFactorySidebarItem(page, '/kfactory');
  await openAccountMenu(page, localOwner.email);
  await expect(page.getByRole('menuitem', { name: 'KFactory' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-allowed-sidebar.png'));
  await kfactorySidebarLink(page).click();
  await expect(page).toHaveURL(/\/kfactory$/);
  await expect(page.getByRole('heading', { name: 'Tasks', exact: true })).toBeVisible();
  await expect(
    page.getByText('No KFactory plans yet. Create a task through the KFactory API to get started.')
  ).toBeVisible();
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-viewer-empty-state.png'));
  await context.close();
});

test('second owner cannot read another owner data through direct links', async ({ browser }) => {
  const { db, close } = createViewerDb();
  let otherOwner: ViewerOwner;
  try {
    otherOwner = await createViewerOwner(db, 'second-owner');
  } finally {
    await close();
  }
  const context = await browser.newContext({
    baseURL: kfactoryViewerPrimaryBaseUrl(),
    storageState: storageStateFor(otherOwner),
    viewport: desktopViewport,
  });
  const page = await context.newPage();
  await gotoHydratedAppPage(
    page,
    `/kfactory?task=${scenario.featureTaskV1.id}&document=${scenario.featureDocumentV1.id}&message=${scenario.openQuestion.id}`
  );
  await expect(page.getByText('The selected plan is not available.')).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: 'Task explorer' }).getByRole('link')
  ).toHaveCount(1);
  await expect(page.getByText(viewerText.featurePromptV2)).toHaveCount(0);
  await expect(page.getByText(viewerText.featureDocV1)).toHaveCount(0);
  await expect(page.getByText(viewerText.openQuestionBody)).toHaveCount(0);
  const bodyText = await page.locator('body').innerText();
  expect(bodyText).not.toContain(scenario.featureTaskV1.id);
  expect(bodyText).not.toContain(scenario.featureDocumentV1.id);
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-second-owner-denied.png'));
  await context.close();
});

test('viewer shows a pending status while the next view loads', async ({ browser }) => {
  const context = await browser.newContext({
    baseURL: kfactoryViewerPrimaryBaseUrl(),
    storageState: storageStateFor(owner),
    viewport: desktopViewport,
  });
  const page = await context.newPage();
  await gotoHydratedAppPage(page, `/kfactory?task=${scenario.featureTaskV1.id}`);
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route('**/kfactory?**', async route => {
    const request = route.request();
    if (request.headers()['rsc'] === '1' && request.url().includes('tab=execution')) {
      await gate;
    }
    await route.continue();
  });
  await page.getByRole('tab', { name: /^Tasks/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Loading view…' })).toBeVisible();
  await expect(page.getByRole('tabpanel')).toHaveAttribute('aria-busy', 'true');
  release();
  await expect(page.getByRole('tab', { name: /^Tasks/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel')).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByRole('status').filter({ hasText: 'Loading view…' })).toHaveCount(0);
  await context.close();
});

test('revoked permission hides navigation and denies direct links while ordinary Cloud pages load', async ({
  browser,
}) => {
  const { db, close } = createViewerDb();
  let localOwner: ViewerOwner;
  try {
    localOwner = await createViewerOwner(db, 'revoked');
  } finally {
    await close();
  }
  const context = await browser.newContext({
    baseURL: kfactoryViewerPrimaryBaseUrl(),
    storageState: storageStateFor(localOwner),
    viewport: desktopViewport,
  });
  const page = await context.newPage();

  await expectOrdinaryCloudPage(page, kfactoryViewerPrimaryBaseUrl());
  await expectKFactorySidebarItem(page, '/kfactory');

  const { db: dbWrite, close: closeWrite } = createViewerDb();
  try {
    await setFactoryPermission(dbWrite, localOwner.id, false);
  } finally {
    await closeWrite();
  }

  const uiAccessResponse = page.waitForResponse(response => isUiAccessUrl(response.url()), {
    timeout: 30_000,
  });
  await page.goto(`${kfactoryViewerPrimaryBaseUrl()}/profile`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  await uiAccessResponse;
  await expect(page.locator('header')).toContainText('Profile');
  await expect(kfactorySidebarLink(page)).toHaveCount(0);
  await openAccountMenu(page, localOwner.email);
  await expect(page.getByRole('menuitem', { name: 'KFactory' })).toHaveCount(0);
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-revoked-sidebar.png'));
  await page.keyboard.press('Escape');

  const denied = await page.goto(`${kfactoryViewerPrimaryBaseUrl()}/kfactory`, {
    waitUntil: 'domcontentloaded',
  });
  expect(denied?.status()).toBe(404);
  const deniedTask = await page.goto(
    `${kfactoryViewerPrimaryBaseUrl()}/kfactory?task=${scenario.featureTaskV1.id}`,
    { waitUntil: 'domcontentloaded' }
  );
  expect(deniedTask?.status()).toBe(404);
  await expect(page.getByText(viewerText.featurePromptV2)).toHaveCount(0);

  await expectOrdinaryCloudPage(page, kfactoryViewerPrimaryBaseUrl());
  await context.close();
});

test('organization member opens the organization viewer without seeing personal data', async ({
  browser,
  playwright,
}) => {
  const { db, close } = createViewerDb();
  let orgOwner: ViewerOwner;
  let organizationId: string;
  let otherOrganizationId: string;
  try {
    orgOwner = await createViewerOwner(db, 'organization-member', { isAdmin: false });
    organizationId = randomUUID();
    otherOrganizationId = randomUUID();
    await db.insert(organizations).values([
      {
        id: organizationId,
        name: 'Playwright KFactory Organization',
        created_by_kilo_user_id: orgOwner.id,
      },
      {
        id: otherOrganizationId,
        name: 'Playwright KFactory Other Org',
        created_by_kilo_user_id: orgOwner.id,
      },
    ]);
    await db.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: orgOwner.id,
      role: 'member',
    });
  } finally {
    await close();
  }

  const api = await newRequestContextFor(playwright.request, orgOwner);
  const scopeHeaders = { 'X-KiloCode-OrganizationId': organizationId };
  const configuration = await apiCall<{ id: string; currentRevisionId: string }>(
    api,
    'POST',
    '/api/kfactory/configurations',
    {},
    scopeHeaders
  );
  const task = await apiCall<{ id: string; prompt: string }>(
    api,
    'POST',
    '/api/kfactory/tasks',
    {
      configurationId: configuration.id,
      configurationRevisionId: configuration.currentRevisionId,
      prompt: 'Organization viewer prompt.',
      units: [{ id: 'A', description: 'Organization viewer unit.' }],
    },
    scopeHeaders
  );
  await api.dispose();

  const context = await browser.newContext({
    baseURL: kfactoryViewerPrimaryBaseUrl(),
    storageState: storageStateFor(orgOwner),
    viewport: desktopViewport,
  });
  const page = await context.newPage();
  const kfactoryRequests = trackKFactoryApiWrites(context);

  const orgPath = `/organizations/${organizationId}/kfactory`;
  await gotoHydratedAppPage(page, `${orgPath}?task=${task.id}`);
  await expect(page.locator('header').first()).toContainText('KFactory');
  await expectKFactorySidebarItem(page, orgPath);
  const tree = page.getByRole('navigation', { name: 'Task explorer' });
  await expect(tree.getByRole('link', { name: /Organization viewer prompt/ })).toBeVisible();
  await expect(page).toHaveURL(
    new RegExp(`/organizations/${organizationId}/kfactory\\?task=${task.id}`)
  );
  const orgLinks = await page
    .locator('a')
    .evaluateAll(anchors => anchors.map(anchor => anchor.getAttribute('href')).filter(Boolean));
  expect(orgLinks.some(href => typeof href === 'string' && href.startsWith('/kfactory'))).toBe(
    false
  );
  await captureViewerScreenshot(page, join(screenshotDir, 'desktop-org-viewer.png'));

  await gotoHydratedAppPage(page, '/kfactory');
  const personalTree = page.getByRole('navigation', { name: 'Task explorer' });
  await expect(personalTree.getByRole('link', { name: /Organization viewer prompt/ })).toHaveCount(
    0
  );
  await expect(page.locator('body')).not.toContainText('Organization viewer prompt.');

  const denied = await gotoHydratedAppPage(page, `/organizations/${otherOrganizationId}/kfactory`);
  expect(denied).not.toBeNull();
  // Organization routes stream inside the organization loading boundary, so the
  // generic not-found page is rendered even though the shell response is 200.
  await expect(page.locator('main')).toContainText('Page not found', { timeout: 30_000 });
  const sidebar = page.locator('[data-sidebar="sidebar"]:visible');
  await expect(sidebar).toBeVisible({ timeout: 30_000 });
  await expect(sidebar.getByRole('link', { name: 'Cloud Agent', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(kfactorySidebarLink(page)).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('Organization viewer prompt.');
  expect(kfactoryRequests).toEqual([]);
  await context.close();
});

test('organization teammate sees shared plans and loses access after membership removal', async ({
  browser,
  playwright,
}) => {
  const { db, close } = createViewerDb();
  let orgOwner: ViewerOwner;
  let teammate: ViewerOwner;
  let organizationId: string;
  try {
    orgOwner = await createViewerOwner(db, 'teammate-owner', { isAdmin: false });
    teammate = await createViewerOwner(db, 'teammate-member', { isAdmin: false });
    organizationId = randomUUID();
    await db.insert(organizations).values({
      id: organizationId,
      name: 'Playwright KFactory Teammate Organization',
      created_by_kilo_user_id: orgOwner.id,
    });
    await db.insert(organization_memberships).values([
      { organization_id: organizationId, kilo_user_id: orgOwner.id, role: 'member' },
      { organization_id: organizationId, kilo_user_id: teammate.id, role: 'member' },
    ]);
  } finally {
    await close();
  }

  const api = await newRequestContextFor(playwright.request, orgOwner);
  const scopeHeaders = { 'X-KiloCode-OrganizationId': organizationId };
  const configuration = await apiCall<{ id: string; currentRevisionId: string }>(
    api,
    'POST',
    '/api/kfactory/configurations',
    {},
    scopeHeaders
  );
  const task = await apiCall<{ id: string }>(
    api,
    'POST',
    '/api/kfactory/tasks',
    {
      configurationId: configuration.id,
      configurationRevisionId: configuration.currentRevisionId,
      prompt: 'Shared organization prompt.',
      units: [{ id: 'A', description: 'Shared organization unit.' }],
    },
    scopeHeaders
  );
  await api.dispose();

  const context = await browser.newContext({
    baseURL: kfactoryViewerPrimaryBaseUrl(),
    storageState: storageStateFor(teammate),
    viewport: desktopViewport,
  });
  const page = await context.newPage();
  const orgPath = `/organizations/${organizationId}/kfactory`;

  await gotoHydratedAppPage(page, `${orgPath}?task=${task.id}`);
  await expect(
    page.getByRole('navigation', { name: 'Task explorer' }).getByRole('link', {
      name: /Shared organization prompt/,
    })
  ).toBeVisible();
  await expect(page.locator('body')).toContainText('Shared organization prompt.');
  await expectKFactorySidebarItem(page, orgPath);

  await gotoHydratedAppPage(page, '/kfactory');
  await expect(
    page.getByRole('navigation', { name: 'Task explorer' }).getByRole('link', {
      name: /Shared organization prompt/,
    })
  ).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('Shared organization prompt.');

  const { db: dbWrite, close: closeWrite } = createViewerDb();
  try {
    await dbWrite
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, teammate.id)
        )
      );
  } finally {
    await closeWrite();
  }

  await gotoHydratedAppPage(page, `${orgPath}?task=${task.id}`);
  await expect(page.locator('main')).toContainText('Page not found', { timeout: 30_000 });
  await expect(page.locator('body')).not.toContainText('Shared organization prompt.');
  const sidebar = page.locator('[data-sidebar="sidebar"]:visible');
  await expect(sidebar.getByRole('link', { name: 'Cloud Agent', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(kfactorySidebarLink(page)).toHaveCount(0);
  await expectOrdinaryCloudPage(page, kfactoryViewerPrimaryBaseUrl());
  await context.close();
});
