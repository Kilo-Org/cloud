import { test, expect } from '@chromatic-com/playwright';
import type { Page } from '@playwright/test';
import { createE2eUser, signInAs } from '../uts/session';

async function expectShellBasics(page: Page) {
  const skipLink = page.getByRole('link', { name: 'Skip to main content' });
  const main = page.getByRole('main');

  await expect(main).toHaveCount(1);
  await expect(main).toBeVisible();
  await expect(main).toHaveAttribute('id', 'main-content');

  await page.keyboard.press('Tab');
  await expect(skipLink).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(page.locator('#main-content')).toBeFocused();

  const sidebarControls = page.getByRole('button', { name: 'Toggle sidebar' });
  await expect(sidebarControls).toHaveCount(1);

  for (const control of await sidebarControls.all()) {
    const box = await control.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
  }

  const sidebarRail = page.locator('[data-sidebar="rail"]');
  await expect(sidebarRail).toHaveAttribute('tabindex', '-1');

  const railBox = await sidebarRail.boundingBox();
  expect(railBox?.width).toBeLessThan(44);
}

test.describe('authenticated app shell accessibility', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('exposes skip link, single main landmark, current nav state, and touch-safe sidebar controls', async ({
    page,
  }) => {
    await signInAs(page.context(), await createE2eUser('app-shell'));
    await page.goto('/usage');
    await page.waitForURL(url => url.pathname === '/usage', { timeout: 30_000 });

    await expectShellBasics(page);
    await expect(page.locator('header').first()).toHaveCSS('height', '56px');

    await expect(
      page.locator('[data-sidebar="menu"]').getByRole('link', { name: /^Usage$/ })
    ).toHaveAttribute('aria-current', 'page');
  });

  test.describe('admin shell', () => {
    test('exposes admin shell landmarks, current nav state, and canonical topbar', async ({
      page,
    }) => {
      await signInAs(page.context(), await createE2eUser('app-shell', { isAdmin: true }));
      await page.goto('/admin');
      await page.waitForURL(url => url.pathname === '/admin/users', { timeout: 30_000 });

      await expectShellBasics(page);
      await expect(page.locator('header').first()).toHaveCSS('height', '56px');
      await expect(
        page.locator('[data-sidebar="menu"]').getByRole('link', { name: /^Users$/ })
      ).toHaveAttribute('aria-current', 'page');
    });
  });
});
