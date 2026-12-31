import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import type {
  SmokeCaseResult,
  SmokeEvidence,
  SmokeManifest,
  SmokeTaskManifest,
  SmokeWaitingReasonManifest,
  SmokeWorkspaceManifest,
} from '../../src/lib/kfactory/m0-smoke/types';
import {
  captureViewerScreenshot,
  expectKFactorySidebarItem,
  expectOrdinaryCloudPage,
  gotoHydratedAppPage,
  kfactorySidebarLink,
  reloadHydratedAppPage,
} from '../kfactory-viewer/fixture';

export const DESKTOP_VIEWPORT = { width: 1280, height: 900 } as const;

export function loadBrowserManifest(reportDir: string): SmokeManifest {
  const statePath = path.join(reportDir, 'state.json');
  const parsed: unknown = JSON.parse(readFileSync(statePath, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('manifest' in parsed) ||
    typeof (parsed as { manifest?: unknown }).manifest !== 'object'
  ) {
    throw new Error(`Invalid M0 smoke state at ${statePath}`);
  }
  const manifest = (parsed as { manifest: SmokeManifest }).manifest;
  if (manifest.version !== 1 || typeof manifest.workspaces !== 'object') {
    throw new Error(`Unsupported M0 smoke manifest at ${statePath}`);
  }
  return manifest;
}

export async function recordBrowserCase(
  cases: SmokeCaseResult[],
  meta: { id: string; area: string; title: string; expected: string },
  run: () => Promise<{ actual: string; details?: SmokeEvidence }>
): Promise<void> {
  try {
    const result = await run();
    cases.push({
      id: meta.id,
      phase: 'browser',
      area: meta.area,
      title: meta.title,
      expected: meta.expected,
      actual: result.actual,
      outcome: 'passed',
      retries: 0,
      failureEvidence: null,
      details: result.details ?? null,
    });
  } catch (error) {
    if (process.env.KFACTORY_M0_DEBUG_BROWSER === '1') {
      console.error(`browser check ${meta.id} failed`, error);
    }
    cases.push({
      id: meta.id,
      phase: 'browser',
      area: meta.area,
      title: meta.title,
      expected: meta.expected,
      actual: 'failed: browser check did not pass',
      outcome: 'failed',
      retries: 0,
      failureEvidence: `browser check failed at ${meta.id} (${error instanceof Error ? error.name : 'unknown'})`,
      details: null,
    });
    throw new Error(`browser check failed: ${meta.id}`);
  }
}

async function openSection(page: Page, name: string) {
  const summary = page
    .locator('summary')
    .filter({ hasText: new RegExp(`^${name}`) })
    .first();
  const details = summary.locator('xpath=ancestor::details[1]');
  await expect(details).toBeVisible();
  if (!(await details.evaluate(node => (node as HTMLDetailsElement).open))) {
    await summary.click();
  }
  await expect(details).toHaveJSProperty('open', true);
}

function rowWithText(root: Page | Locator, text: string): Locator {
  return root.locator('tr').filter({ hasText: text }).first();
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function waitingReasonToken(waiting: SmokeWaitingReasonManifest): string {
  if (waiting.conditionId) return waiting.conditionId;
  if (waiting.reason) return waiting.reason.replace(/_/g, ' ');
  return waiting.kind;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function documentViewerUrl(
  viewerPath: string,
  taskId: string,
  document: SmokeTaskManifest['documents'][number],
  revisionId?: string
): string {
  const params = new URLSearchParams({ task: taskId, document: document.id });
  if (document.scope === 'unit' && document.scopeId) params.set('unit', document.scopeId);
  if (document.scope === 'milestone' && document.scopeId) {
    params.set('milestone', document.scopeId);
  }
  if (revisionId) params.set('documentRevision', revisionId);
  return `${viewerPath}?${params.toString()}`;
}

function promptFragments(manifest: SmokeManifest): string[] {
  const fragments = new Set<string>();
  const add = (value: string) => {
    const normalized = normalizeText(value);
    if (normalized.length >= 12) fragments.add(normalized.slice(0, 60));
  };
  for (const workspace of Object.values(manifest.workspaces)) {
    if (!workspace) continue;
    for (const task of workspace.tasks) {
      for (const value of [task.currentPrompt, ...task.historical.map(item => item.prompt)]) {
        add(value);
      }
    }
    for (const configuration of workspace.configurations) {
      add(configuration.current.prompt);
      for (const skill of configuration.current.skills) add(skill.text);
      for (const revision of configuration.historical) {
        add(revision.prompt);
        for (const skill of revision.skills) add(skill.text);
      }
    }
  }
  return [...fragments];
}

function allTaskIds(manifest: SmokeManifest): string[] {
  const ids = new Set<string>();
  for (const workspace of Object.values(manifest.workspaces)) {
    if (!workspace) continue;
    for (const task of workspace.tasks) ids.add(task.id);
  }
  return [...ids];
}

async function expectNoPromptContent(
  page: Page,
  manifest: SmokeManifest,
  label: string
): Promise<void> {
  const bodyText = normalizeText(await page.locator('body').innerText());
  for (const fragment of promptFragments(manifest)) {
    expect(bodyText, `${label} leaked prompt content`).not.toContain(fragment);
  }
}

async function expectNoKFactoryPopupItem(page: Page): Promise<void> {
  const trigger = page.locator('button').filter({ hasText: '@' }).first();
  if ((await trigger.count()) === 0) return;
  await trigger.click();
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'KFactory' })).toHaveCount(0);
  await page.keyboard.press('Escape');
}

async function checkConfigurationHistory(
  page: Page,
  viewerPath: string,
  workspace: SmokeWorkspaceManifest
): Promise<number> {
  if (workspace.configurations.length === 0) return 0;
  const configuration = workspace.configurations[0];
  if (!configuration) return 0;
  await gotoHydratedAppPage(page, viewerPath);
  const tree = page.getByRole('navigation', { name: 'Task explorer' });
  await tree.getByRole('link', { name: 'Profiles' }).click();
  await rowWithText(page, configuration.id)
    .getByRole('link', { name: /Inspect profile/ })
    .click();
  const profileDetail = page.getByRole('region', { name: 'Profile detail' });
  await expect(page.getByLabel('Profile prompt')).toContainText(configuration.current.prompt);
  const historical = configuration.historical.at(-1);
  if (historical) {
    await rowWithText(profileDetail, historical.revisionId)
      .getByRole('link', { name: /Inspect .*version/ })
      .click();
    await expect(page.getByLabel('Profile prompt')).toContainText(historical.prompt);
    await reloadHydratedAppPage(page);
    await expect(page.getByLabel('Profile prompt')).toContainText(historical.prompt);
  }
  return 1;
}

async function checkTaskContent(
  page: Page,
  workspace: SmokeWorkspaceManifest,
  task: SmokeTaskManifest,
  options: { light: boolean }
): Promise<{
  prompts: number;
  documents: number;
  historicalDocuments: number;
  handoffs: number;
  messages: number;
  journal: number;
  units: number;
}> {
  const counts = {
    prompts: 0,
    documents: 0,
    historicalDocuments: 0,
    handoffs: 0,
    messages: 0,
    journal: 0,
    units: 0,
  };
  const viewerPath = workspace.viewerPath;
  await gotoHydratedAppPage(page, `${viewerPath}?task=${task.id}`);
  await expect(page.locator('header').first()).toContainText('KFactory');
  const tree = page.getByRole('navigation', { name: 'Task explorer' });
  await expect(tree.getByRole('link', { name: task.currentPrompt.split('\n')[0] })).toBeVisible();
  await openSection(page, 'Task details and prompt history');
  await expect(page.getByLabel('Task prompt')).toContainText(task.currentPrompt);
  const taskDetails = page.getByRole('region', { name: 'Task details' });
  await expect(taskDetails).toContainText(task.currentRevisionId);
  const promptVersions = page.getByRole('region', { name: 'Prompt versions' });
  await expect(promptVersions).toContainText(task.currentRevisionId);
  counts.prompts += 1;
  const historical = task.historical.at(-1);
  if (historical) {
    await rowWithText(promptVersions, historical.revisionId)
      .getByRole('link', { name: /Inspect .*version/ })
      .click();
    await expect(page.getByLabel('Task prompt')).toContainText(historical.prompt);
    await reloadHydratedAppPage(page);
    await expect(page.getByLabel('Task prompt')).toContainText(historical.prompt);
    counts.prompts += 1;
    await gotoHydratedAppPage(page, `${viewerPath}?task=${task.id}`);
  }

  for (const milestone of task.milestones) {
    await expect(tree.getByRole('link', { name: milestone.id })).toBeVisible();
  }

  await page.getByRole('tab', { name: /^Tasks/ }).click();
  const workUnits = page.getByRole('list', { name: 'Work units' });
  await expect(workUnits.getByRole('link')).toHaveCount(task.units.length);
  const firstUnit = task.units[0];
  if (firstUnit) {
    await workUnits.getByRole('link').first().click();
    const unitRegion = page.getByRole('region', { name: 'Unit details' });
    await expect(unitRegion).toContainText(firstUnit.description);
    const checklistItem = firstUnit.checklist[0];
    if (checklistItem) await expect(unitRegion).toContainText(checklistItem.label);
    await openSection(page, 'Transition readiness and evidence');
    await expect(unitRegion).toContainText('Ready transitions');
    const unitTransition = task.transitions.find(
      item => item.target.kind === 'unit' && item.target.unitId === firstUnit.id
    );
    if (unitTransition) {
      const ready = unitTransition.readyTransitions[0];
      if (ready) await expect(unitRegion).toContainText(ready);
      const waiting = unitTransition.waitingReasons[0];
      if (waiting) {
        const token = waitingReasonToken(waiting);
        if (token) await expect(unitRegion).toContainText(token);
      }
    }
    await page.getByRole('link', { name: 'Close unit details' }).click();
    counts.units += 1;
  }
  const taskTransition = task.transitions.find(item => item.target.kind === 'task');
  if (taskTransition) {
    await openSection(page, 'Task readiness and evidence');
    const ready = taskTransition.readyTransitions[0];
    if (ready) await expect(page.locator('body')).toContainText(ready);
    const waiting = taskTransition.waitingReasons[0];
    if (waiting) {
      const token = waitingReasonToken(waiting);
      if (token) await expect(page.locator('body')).toContainText(token);
    }
  }
  if (task.milestones.length > 0) {
    await page.getByRole('tab', { name: 'Diagram' }).click();
    await expect(page.getByRole('region', { name: 'Unit dependency diagram' })).toBeVisible();
  }
  await expect(
    page.locator('main form, main button[type="submit"], main input, main select, main textarea')
  ).toHaveCount(0);

  await gotoHydratedAppPage(page, `${viewerPath}?task=${task.id}&tab=execution`);
  await openSection(page, 'Journal');
  const journalRegion = page.getByRole('region', { name: 'Journal' });
  await expect(journalRegion).toBeVisible();
  const actions = [...new Set(task.journalEntries.map(entry => entry.action))];
  if (actions.length > 0) {
    const actionPattern = new RegExp(actions.map(escapeRegExp).join('|'));
    await expect(journalRegion).toContainText(actionPattern);
    counts.journal += 1;
  }

  if (!options.light) {
    for (const document of task.documents) {
      await gotoHydratedAppPage(page, documentViewerUrl(viewerPath, task.id, document));
      const contentLabel = page.getByLabel('Document content');
      if (document.current.content.length > 0) {
        await expect(contentLabel).toHaveText(document.current.content);
      }
      counts.documents += 1;
      const oldDocument = document.historical.at(-1);
      if (oldDocument) {
        await gotoHydratedAppPage(
          page,
          documentViewerUrl(viewerPath, task.id, document, oldDocument.revisionId)
        );
        await expect(contentLabel).toHaveText(oldDocument.content);
        await reloadHydratedAppPage(page);
        await expect(contentLabel).toHaveText(oldDocument.content);
        counts.historicalDocuments += 1;
      }
    }
    for (const handoff of task.handoffs) {
      await gotoHydratedAppPage(
        page,
        `${viewerPath}?task=${task.id}&tab=execution&handoff=${handoff.id}`
      );
      await openSection(page, 'Handoffs');
      await expect(page.getByLabel('Handoff summary')).toContainText(handoff.current.summary);
      if (handoff.current.notes.length > 0) {
        await expect(page.getByLabel('Handoff notes')).toContainText(handoff.current.notes);
      }
      counts.handoffs += 1;
      const oldHandoff = handoff.historical.at(-1);
      if (oldHandoff) {
        await gotoHydratedAppPage(
          page,
          `${viewerPath}?task=${task.id}&tab=execution&handoff=${handoff.id}&handoffRevision=${oldHandoff.revisionId}`
        );
        await openSection(page, 'Handoffs');
        await expect(page.getByLabel('Handoff summary')).toContainText(oldHandoff.summary);
        await reloadHydratedAppPage(page);
        await openSection(page, 'Handoffs');
        await expect(page.getByLabel('Handoff summary')).toContainText(oldHandoff.summary);
      }
    }
    for (const message of task.messages) {
      await gotoHydratedAppPage(
        page,
        `${viewerPath}?task=${task.id}&tab=execution&message=${message.id}`
      );
      await openSection(page, 'Messages');
      await expect(page.getByLabel('Message body')).toContainText(message.body);
      counts.messages += 1;
    }
  }
  return counts;
}

export async function checkWorkspaceViewer(args: {
  page: Page;
  baseUrl: string;
  manifest: SmokeManifest;
  workspace: SmokeWorkspaceManifest;
  screenshotDir: string;
  light?: boolean;
}): Promise<{ actual: string; details: SmokeEvidence }> {
  const { page, baseUrl, workspace, screenshotDir } = args;
  const light = args.light ?? false;
  await expectOrdinaryCloudPage(page, baseUrl);
  await gotoHydratedAppPage(page, workspace.viewerPath);
  await expect(page.locator('header').first()).toContainText('KFactory');
  await expectKFactorySidebarItem(page, workspace.viewerPath);
  await expectNoKFactoryPopupItem(page);
  await captureViewerScreenshot(
    page,
    path.join(screenshotDir, `${workspace.workspaceKey}-sidebar.png`)
  );

  const configurations = await checkConfigurationHistory(page, workspace.viewerPath, workspace);
  const totals = {
    tasks: 0,
    prompts: 0,
    units: 0,
    journal: 0,
    documents: 0,
    historicalDocuments: 0,
    handoffs: 0,
    messages: 0,
  };
  const tasks = light ? workspace.tasks.slice(0, 2) : workspace.tasks;
  for (const task of tasks) {
    const counts = await checkTaskContent(page, workspace, task, { light });
    totals.tasks += 1;
    totals.prompts += counts.prompts;
    totals.units += counts.units;
    totals.journal += counts.journal;
    totals.documents += counts.documents;
    totals.historicalDocuments += counts.historicalDocuments;
    totals.handoffs += counts.handoffs;
    totals.messages += counts.messages;
    await captureViewerScreenshot(
      page,
      path.join(screenshotDir, `${workspace.workspaceKey}-task-${totals.tasks}.png`)
    );
  }
  return {
    actual: `${totals.tasks} tasks, ${configurations} profiles, ${totals.prompts} prompt versions, ${totals.units} units, ${totals.journal} journals, ${totals.documents} documents, ${totals.historicalDocuments} old documents, ${totals.handoffs} handoffs, ${totals.messages} messages verified read-only`,
    details: { ...totals, profiles: configurations },
  };
}

export async function checkDeniedActorViewer(args: {
  page: Page;
  baseUrl: string;
  manifest: SmokeManifest;
  screenshotDir: string;
}): Promise<{ actual: string; details: SmokeEvidence }> {
  const { page, baseUrl, manifest, screenshotDir } = args;
  await expectOrdinaryCloudPage(page, baseUrl);
  await expect(kfactorySidebarLink(page)).toHaveCount(0);
  await expectNoKFactoryPopupItem(page);
  await captureViewerScreenshot(page, path.join(screenshotDir, 'ungranted-sidebar.png'));

  const denied = await page.goto(`${baseUrl}/kfactory`, { waitUntil: 'domcontentloaded' });
  expect(denied?.status()).toBe(404);
  await expectNoPromptContent(page, manifest, 'ungranted personal viewer');
  const taskId = allTaskIds(manifest)[0];
  if (taskId) {
    const deniedTask = await page.goto(`${baseUrl}/kfactory?task=${taskId}`, {
      waitUntil: 'domcontentloaded',
    });
    expect(deniedTask?.status()).toBe(404);
    await expectNoPromptContent(page, manifest, 'ungranted task link');
  }
  const orgDenied = await page.goto(
    `${baseUrl}/organizations/${manifest.organizations.x}/kfactory`,
    { waitUntil: 'domcontentloaded' }
  );
  if (orgDenied?.status() !== 404) {
    await expect(page.locator('body')).toContainText(/not found/i);
  }
  await expectNoPromptContent(page, manifest, 'ungranted organization viewer');
  await captureViewerScreenshot(page, path.join(screenshotDir, 'ungranted-denied.png'));
  return {
    actual:
      'ungranted account hides navigation and gets denied on personal, task and organization viewer routes without content leaks',
    details: { deniedRoutes: 3 },
  };
}

export async function checkCrossWorkspaceViewer(args: {
  page: Page;
  baseUrl: string;
  manifest: SmokeManifest;
  workspace: SmokeWorkspaceManifest;
  screenshotDir: string;
  deniedOrgPaths?: string[];
}): Promise<{ actual: string; details: SmokeEvidence }> {
  const { page, manifest, workspace, screenshotDir } = args;
  let checked = 0;
  for (const deniedTaskId of workspace.deniedTaskIds) {
    await gotoHydratedAppPage(page, `${workspace.viewerPath}?task=${deniedTaskId}`);
    await expect(page.locator('body')).toContainText(/not available|not found/i);
    await expectNoPromptContent(page, manifest, `${workspace.workspaceKey} cross-workspace link`);
    await expect(page.locator('body')).not.toContainText(deniedTaskId);
    checked += 1;
  }
  for (const deniedConfigurationId of workspace.deniedConfigurationIds) {
    const params = new URLSearchParams({
      section: 'profiles',
      configuration: deniedConfigurationId,
    });
    await gotoHydratedAppPage(page, `${workspace.viewerPath}?${params.toString()}`);
    await expect(page.locator('body')).toContainText(/not available|not found/i);
    await expectNoPromptContent(page, manifest, `${workspace.workspaceKey} denied profile link`);
    await expect(page.locator('body')).not.toContainText(deniedConfigurationId);
    checked += 1;
  }
  await captureViewerScreenshot(
    page,
    path.join(screenshotDir, `${workspace.workspaceKey}-cross-workspace-denied.png`)
  );
  for (const deniedPath of args.deniedOrgPaths ?? []) {
    await gotoHydratedAppPage(page, deniedPath);
    await expect(page.locator('main')).toContainText('Page not found', { timeout: 30_000 });
    await expectNoPromptContent(page, manifest, `denied org route ${deniedPath}`);
    checked += 1;
  }
  return {
    actual: `verified ${checked} cross-workspace deep links and denied organization routes without content leaks`,
    details: { checked },
  };
}

export function workspacesForActor(
  manifest: SmokeManifest,
  actorPrefix: 'a' | 'b' | 'superadmin'
): SmokeWorkspaceManifest[] {
  return Object.values(manifest.workspaces).filter(
    (workspace): workspace is SmokeWorkspaceManifest =>
      workspace !== undefined && workspace.workspaceKey.startsWith(`${actorPrefix}-`)
  );
}
