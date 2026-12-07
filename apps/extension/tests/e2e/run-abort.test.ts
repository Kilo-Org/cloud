/* eslint-disable import/no-nodejs-modules, jest/no-conditional-in-test */
import { expect, test } from '@playwright/test';
import { rm } from 'node:fs/promises';
import {
  launchExtensionContext,
  seedExtensionAuth,
  startFixtureServer,
} from './extension-context-fixture';
import {
  dangerousToolNames,
  installChatCompletionAbortObserver,
  mockKiloApi,
  safeToolNames,
  wasChatCompletionAborted,
} from './kilo-api-fixture';

test('new conversation keeps the running request in its original tab', async () => {
  const fixture = await startFixtureServer();
  const { promise: pendingCompletion, resolve: releaseCompletion } = Promise.withResolvers<void>();
  const { context, extensionId, userDataDir } = await launchExtensionContext();

  try {
    await mockKiloApi(context, {
      beforeFirstCompletion: () => pendingCompletion,
      firstCompletionEvents: [{ choices: [{ delta: { content: 'Original tab completed.' } }] }],
      toolNames: safeToolNames,
    });

    const page = await context.newPage();
    await page.goto(fixture.url);

    const sidePanel = await context.newPage();
    await sidePanel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await seedExtensionAuth(sidePanel);
    await sidePanel.reload();
    await installChatCompletionAbortObserver(sidePanel);

    await sidePanel.getByLabel('Message agent').fill('Original tab');
    await expect(sidePanel.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await sidePanel.getByLabel('Message agent').press('Enter');

    await expect(sidePanel.getByRole('button', { name: 'Stop' })).toBeVisible();
    await sidePanel.getByLabel('New conversation').click();

    const emptyHint = sidePanel.getByLabel('Agent conversation').getByText(/Ask Kilo about /u);
    await expect(emptyHint).toBeVisible();
    const hintBox = await emptyHint.boundingBox();
    expect(hintBox).not.toBeNull();
    expect(hintBox?.height ?? 0).toBeGreaterThan(0);
    await expect.poll(() => wasChatCompletionAborted(sidePanel)).toBe(false);
    await sidePanel.getByRole('tab', { name: /Original tab/u }).click();
    await expect(sidePanel.getByRole('button', { name: 'Stop' })).toBeVisible();
    releaseCompletion();
    await expect(sidePanel.getByText('Original tab completed.')).toBeVisible();
  } finally {
    releaseCompletion();
    await context.close();
    await fixture.close();
    await rm(userDataDir, { force: true, recursive: true });
  }
});

test('closing the selected tab aborts a running request', async () => {
  const fixture = await startFixtureServer();
  const { promise: pendingCompletion, resolve: releaseCompletion } = Promise.withResolvers<void>();
  const { context, extensionId, userDataDir } = await launchExtensionContext();

  try {
    await mockKiloApi(context, {
      beforeFirstCompletion: () => pendingCompletion,
      toolNames: dangerousToolNames,
    });

    const page = await context.newPage();
    await page.goto(fixture.url);

    const sidePanel = await context.newPage();
    await sidePanel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await seedExtensionAuth(sidePanel);
    await sidePanel.reload();
    await installChatCompletionAbortObserver(sidePanel);

    await sidePanel.getByRole('button', { name: /Safe mode/u }).click();
    await sidePanel.getByRole('button', { name: 'Dangerous' }).click();
    await sidePanel.getByLabel('Message agent').fill('Inspect this tab');
    await expect(sidePanel.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await sidePanel.getByLabel('Message agent').press('Enter');

    await expect(sidePanel.getByRole('button', { name: 'Stop' })).toBeVisible();
    await page.close();

    await expect(sidePanel.getByLabel('Target tab')).toContainText('No tab selected');
    await expect.poll(() => wasChatCompletionAborted(sidePanel)).toBe(true);
    releaseCompletion();
    // The user stopped nothing: the turn must say the target went away and what to do next.
    await expect(
      sidePanel.getByText('The tab you picked closed or is no longer available', { exact: false })
    ).toBeVisible();
    await expect(sidePanel.getByText('Stopped.', { exact: true })).toHaveCount(0);
  } finally {
    releaseCompletion();
    await context.close();
    await fixture.close();
    await rm(userDataDir, { force: true, recursive: true });
  }
});
