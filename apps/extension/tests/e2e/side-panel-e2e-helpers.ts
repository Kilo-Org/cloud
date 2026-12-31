import { expect } from '@playwright/test';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { seedExtensionAuth } from './extension-context-fixture';

export const openAuthedSidePanel = async (
  context: BrowserContext,
  extensionId: string
): Promise<Page> => {
  const sidePanel = await context.newPage();
  await sidePanel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await seedExtensionAuth(sidePanel);
  await sidePanel.reload();
  await expect(sidePanel.getByLabel('New conversation')).toBeEnabled();

  return sidePanel;
};

export const switchToDangerMode = async (sidePanel: Page): Promise<void> => {
  await sidePanel.getByRole('button', { name: /Safe mode/u }).click();
  await sidePanel.getByRole('button', { name: 'Dangerous' }).click();
};

export const toolPanel = (sidePanel: Page, title: string, status: 'completed' | 'failed') =>
  sidePanel.getByText(`${title} ${status}`).locator('xpath=ancestor::details[1]');

export const expandToolPanel = async (panel: Locator): Promise<void> => {
  await expect(panel).toBeVisible();
  if ((await panel.getAttribute('open')) === null) {
    await panel.locator('summary').click();
  }
  await expect(panel).toHaveAttribute('open', '');
};
