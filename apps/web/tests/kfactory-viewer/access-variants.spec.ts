import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { kfactoryViewerBaseUrl, kfactoryViewerPorts } from './env';
import {
  createViewerDb,
  createViewerOwner,
  expectOrdinaryCloudPage,
  isUiAccessUrl,
  openAccountMenu,
  storageStateFor,
  type ViewerOwner,
} from './fixture';

const desktopViewport = { width: 1280, height: 900 };

function viewerBaseUrl(): string {
  return kfactoryViewerBaseUrl(kfactoryViewerPorts().primary);
}

async function seededOwner(label: string): Promise<ViewerOwner> {
  const { db, close } = createViewerDb();
  try {
    return await createViewerOwner(db, label);
  } finally {
    await close();
  }
}

test('disabled Factory hides navigation and denies direct links while ordinary Cloud pages load', async ({
  browser,
}) => {
  test.skip(process.env.KFACTORY_VIEWER_MODE !== 'disabled', 'requires disabled mode');
  const owner = await seededOwner('disabled-factory');
  const context = await browser.newContext({
    baseURL: viewerBaseUrl(),
    storageState: storageStateFor(owner),
    viewport: desktopViewport,
  });
  const page = await context.newPage();

  await expectOrdinaryCloudPage(page);
  await openAccountMenu(page, owner.email);
  await expect(page.getByRole('menuitem', { name: 'KFactory' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  const direct = await page.goto('/kfactory', { waitUntil: 'domcontentloaded' });
  expect(direct?.status()).toBe(404);
  const directTask = await page.goto(`/kfactory?task=${randomUUID()}`, {
    waitUntil: 'domcontentloaded',
  });
  expect(directTask?.status()).toBe(404);
  await expect(page.getByText('KFactory is temporarily unavailable.')).toHaveCount(0);

  await expectOrdinaryCloudPage(page);
  await context.close();
});

test('missing stores hide navigation and deny direct links while ordinary Cloud pages load', async ({
  browser,
}) => {
  test.skip(process.env.KFACTORY_VIEWER_MODE !== 'missing-stores', 'requires missing-stores mode');
  const owner = await seededOwner('missing-stores');
  const context = await browser.newContext({
    baseURL: viewerBaseUrl(),
    storageState: storageStateFor(owner),
    viewport: desktopViewport,
  });
  const page = await context.newPage();

  const uiAccessResponse = page.waitForResponse(response => isUiAccessUrl(response.url()), {
    timeout: 30_000,
  });
  const ordinaryResponse = await page.goto('/profile', {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  expect(ordinaryResponse?.status()).toBe(200);
  await uiAccessResponse;
  await expect(page.locator('header').first()).toContainText('Profile');
  await expect(page.locator('main')).not.toBeEmpty();
  await openAccountMenu(page, owner.email);
  await expect(page.getByRole('menuitem', { name: 'KFactory' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  const direct = await page.goto(`/kfactory?task=${randomUUID()}`, {
    waitUntil: 'domcontentloaded',
  });
  expect(direct?.status()).toBe(200);
  await expect(page.getByText('KFactory is temporarily unavailable.')).toBeVisible();
  await expect(page.getByText('No KFactory plans yet.')).toHaveCount(0);

  await expectOrdinaryCloudPage(page);
  await context.close();
});
