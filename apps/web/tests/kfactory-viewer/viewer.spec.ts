import { test, expect, devices, type APIRequest, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { kfactoryViewerPrimaryBaseUrl } from './env';
import {
  apiCall,
  createViewerDb,
  createViewerOwner,
  expectNoHorizontalOverflow,
  expectOrdinaryCloudPage,
  openAccountMenu,
  readViewerStateSnapshot,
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

  await page.goto('/kfactory', { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await expect(page.locator('header')).toContainText('KFactory');
  await expect(page.getByRole('heading', { name: 'Profiles' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Plans' })).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Plans' }).getByText(scenario.quickTaskV1.id).first()
  ).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Plans' }).getByText(scenario.featureTaskV1.id).first()
  ).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Profiles' }).getByText(scenario.quickConfiguration.id).first()
  ).toBeVisible();

  await page
    .locator('tr')
    .filter({ hasText: scenario.quickTaskV1.id })
    .getByRole('link', { name: 'Open plan' })
    .click();
  await expect(page).toHaveURL(new RegExp(`task=${scenario.quickTaskV1.id}`));
  const planDetail = page.getByRole('region', { name: 'Plan detail' });
  await expect(planDetail).toContainText(scenario.quickTaskV1.id);
  await expect(planDetail).toContainText(scenario.quickTaskV2.currentRevisionId);
  const quickPromptVersions = page.getByRole('region', { name: 'Prompt versions' });
  await expect(quickPromptVersions).toContainText(scenario.quickTaskV1.currentRevisionId);
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.quickPromptV2);
  const quickPlanContent = page.getByRole('region', { name: 'Plan content' });
  await expect(quickPlanContent).toContainText(viewerText.quickUnitV2);
  await expect(quickPlanContent).toContainText(viewerText.quickChecklist);
  await expect(quickPlanContent).toContainText('Direct units');
  await expect(
    page.getByRole('region', { name: 'Transition readiness and evidence' })
  ).toBeVisible();
  await expect(page.getByRole('region', { name: 'Journal' })).toContainText('create_task');

  await rowWithText(quickPromptVersions, scenario.quickTaskV1.currentRevisionId)
    .getByRole('link', { name: /Inspect .*version/ })
    .click();
  await expect(page).toHaveURL(new RegExp(`revision=${scenario.quickTaskV1.currentRevisionId}`));
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.quickPromptV1);
  await expect(page.getByLabel('Task prompt')).not.toContainText(viewerText.quickPromptV2);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.quickPromptV1);
  const priorPromptSection = page.getByText('Selected prior prompt version').locator('..');
  await expect(priorPromptSection).toContainText(scenario.quickTaskV1.currentRevisionId);
  await priorPromptSection.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshotDir, 'desktop-quick-old-prompt.png') });

  await page.goto(`/kfactory?task=${scenario.featureTaskV1.id}`, {
    waitUntil: 'domcontentloaded',
  });
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.featurePromptV2);
  expect(await page.evaluate(() => (window as { __kf_xss?: number }).__kf_xss)).toBeUndefined();
  await expect(page.getByText('Snapshot graph')).toBeVisible();
  await expect(page.getByText('Waiting units')).toBeVisible();
  await expect(page.getByText(viewerText.featureDocV2)).toHaveCount(0);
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

  await page
    .getByRole('region', { name: 'Transition readiness and evidence' })
    .scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshotDir, 'desktop-feature-readiness.png') });

  const documentsRegion = page.getByRole('region', { name: 'Documents' });
  await rowWithText(documentsRegion, 'docs/prd.md')
    .getByRole('link', { name: 'Inspect document' })
    .click();
  await expect(page).toHaveURL(new RegExp(`document=${scenario.featureDocumentV1.id}`));
  await expect(page.getByLabel('Document content')).toHaveText(viewerText.featureDocV2);
  await rowWithText(documentsRegion, scenario.featureDocumentV1.currentRevision.id)
    .getByRole('link', { name: /Inspect .*version/ })
    .click();
  await expect(page).toHaveURL(
    new RegExp(`documentRevision=${scenario.featureDocumentV1.currentRevision.id}`)
  );
  await expect(page.getByLabel('Document content')).toHaveText(viewerText.featureDocV1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByLabel('Document content')).toHaveText(viewerText.featureDocV1);
  await expect(documentsRegion).toContainText(scenario.featureDocumentV2.currentRevision.id);
  await documentsRegion.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshotDir, 'desktop-feature-old-document.png') });

  const handoffsRegion = page.getByRole('region', { name: 'Handoffs' });
  await handoffsRegion.getByRole('link', { name: 'Inspect handoff' }).click();
  await expect(handoffsRegion).toContainText(scenario.handoffV2.id);
  await expect(page.getByLabel('Handoff summary')).toContainText(viewerText.handoffSummaryV2);
  await rowWithText(handoffsRegion, scenario.handoffV1.currentRevision.id)
    .getByRole('link', { name: /Inspect .*version/ })
    .click();
  await expect(page.getByLabel('Handoff summary')).toContainText(viewerText.handoffSummaryV1);
  await expect(page.getByLabel('Handoff notes')).toContainText(viewerText.handoffNotesV1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByLabel('Handoff summary')).toContainText(viewerText.handoffSummaryV1);

  const messagesRegion = page.getByRole('region', { name: 'Messages' });
  await messagesRegion.getByRole('link', { name: 'Open questions' }).click();
  await expect(page).toHaveURL(/messagesView=open-questions/);
  await expect(messagesRegion).toContainText(scenario.openQuestion.id);
  await expect(messagesRegion).not.toContainText(scenario.question.id);
  await rowWithText(messagesRegion, scenario.openQuestion.id)
    .getByRole('link', { name: 'Inspect message' })
    .click();
  await expect(page.getByLabel('Message body')).toContainText(viewerText.openQuestionBody);

  await page.goto(`/kfactory?task=${scenario.featureTaskV1.id}`, {
    waitUntil: 'domcontentloaded',
  });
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
  await expect(page.getByRole('region', { name: 'Journal' })).not.toContainText('create_task');

  await page.goto(`/kfactory?configuration=${scenario.quickConfiguration.id}`, {
    waitUntil: 'domcontentloaded',
  });
  const profileDetail = page.getByRole('region', { name: 'Profile detail' });
  await expect(page.getByLabel('Profile prompt')).toContainText(viewerText.quickConfigPromptV2);
  await rowWithText(profileDetail, scenario.quickConfigurationRevisionV1.id)
    .getByRole('link', { name: /Inspect .*version/ })
    .click();
  await expect(page.getByLabel('Profile prompt')).toContainText(
    scenario.quickConfigurationRevisionV1.prompt
  );
  await expect(page.getByLabel('Profile prompt')).not.toContainText(viewerText.quickConfigPromptV2);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByLabel('Profile prompt')).toContainText(
    scenario.quickConfigurationRevisionV1.prompt
  );
  await profileDetail.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshotDir, 'desktop-profile-old-version.png') });

  await expect(
    page.locator('main form, main button, main input, main select, main textarea')
  ).toHaveCount(0);
  expect(kfactoryRequests).toEqual([]);

  const after = await readViewerStateSnapshot(api, scenario);
  expect(after).toEqual(before);

  await page.goto(`/kfactory?task=${scenario.quickTaskV1.id}`, {
    waitUntil: 'domcontentloaded',
  });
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
  await page.getByRole('link', { name: 'Refresh' }).click();
  await expect(page.getByLabel('Task prompt')).toContainText(viewerText.quickPromptRefresh);
  await expect(page.getByRole('region', { name: 'Plan detail' })).toContainText(
    refreshed.currentRevisionId
  );
  expect(kfactoryRequests).toEqual([]);
  await context.close();
  await api.dispose();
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

  await page.goto(`/kfactory?task=${scenario.featureTaskV1.id}`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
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
  await page.getByRole('region', { name: 'Plan detail' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshotDir, 'mobile-feature-plan.png') });

  const documentsRegion = page.getByRole('region', { name: 'Documents' });
  await rowWithText(documentsRegion, 'docs/prd.md')
    .getByRole('link', { name: 'Inspect document' })
    .click();
  await rowWithText(documentsRegion, scenario.featureDocumentV1.currentRevision.id)
    .getByRole('link', { name: /Inspect .*version/ })
    .click();
  await expect(page.getByLabel('Document content')).toHaveText(viewerText.featureDocV1);
  await expectNoHorizontalOverflow(page);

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
  await openAccountMenu(page, localOwner.email);
  await expect(page.getByRole('menuitem', { name: 'KFactory' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'KFactory' }).click();
  await expect(page).toHaveURL(/\/kfactory$/);
  await expect(page.getByRole('heading', { name: 'Plans' })).toBeVisible();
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
  await page.goto(
    `/kfactory?task=${scenario.featureTaskV1.id}&document=${scenario.featureDocumentV1.id}&message=${scenario.openQuestion.id}`,
    { waitUntil: 'domcontentloaded' }
  );
  await expect(page.getByText('The selected plan is not available.')).toBeVisible();
  await expect(page.getByText('No KFactory plans yet.')).toBeVisible();
  await expect(page.getByText(viewerText.featurePromptV2)).toHaveCount(0);
  await expect(page.getByText(viewerText.featureDocV1)).toHaveCount(0);
  await expect(page.getByText(viewerText.openQuestionBody)).toHaveCount(0);
  const bodyText = await page.locator('body').innerText();
  expect(bodyText).not.toContain(scenario.featureTaskV1.id);
  expect(bodyText).not.toContain(scenario.featureDocumentV1.id);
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
  await openAccountMenu(page, localOwner.email);
  await expect(page.getByRole('menuitem', { name: 'KFactory' })).toBeVisible();
  await page.keyboard.press('Escape');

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
  await openAccountMenu(page, localOwner.email);
  await expect(page.getByRole('menuitem', { name: 'KFactory' })).toHaveCount(0);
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
