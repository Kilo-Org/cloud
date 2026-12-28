import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { kfactoryViewerBaseUrl, kfactoryViewerPorts } from './env';
import {
  captureViewerScreenshot,
  createViewerDb,
  createViewerOwner,
  expectOrdinaryCloudPage,
  isUiAccessUrl,
  kfactorySidebarLink,
  openAccountMenu,
  setupViewerUts,
  storageStateFor,
  type ViewerOwner,
} from './fixture';
import type { FakeUtsServer } from './fake-uts-server';

const screenshotDir =
  process.env.KFACTORY_VIEWER_SCREENSHOT_DIR ??
  join('test-results', 'kfactory-viewer', 'screenshots');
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

let utsServer: FakeUtsServer;

test.beforeAll(async () => {
  utsServer = await setupViewerUts();
});

test.afterAll(async () => {
  await utsServer?.close();
});

test('missing stores hide navigation and deny direct links while ordinary Cloud pages load', async ({
  browser,
}) => {
  test.skip(process.env.KFACTORY_VIEWER_MODE !== 'missing-stores', 'requires missing-stores mode');
  mkdirSync(screenshotDir, { recursive: true });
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
  await expect(kfactorySidebarLink(page)).toHaveCount(0);
  await openAccountMenu(page, owner.email);
  await expect(page.getByRole('menuitem', { name: 'KFactory' })).toHaveCount(0);
  await captureViewerScreenshot(page, join(screenshotDir, 'missing-stores-sidebar.png'));
  await page.keyboard.press('Escape');

  const direct = await page.goto(`/kfactory?task=${randomUUID()}`, {
    waitUntil: 'domcontentloaded',
  });
  expect(direct?.status()).toBe(200);
  await expect(page.getByText('KFactory is temporarily unavailable.')).toBeVisible();
  await expect(page.getByText('No KFactory plans yet.')).toHaveCount(0);
  await captureViewerScreenshot(page, join(screenshotDir, 'missing-stores-unavailable.png'));

  await expectOrdinaryCloudPage(page);
  await context.close();
});
