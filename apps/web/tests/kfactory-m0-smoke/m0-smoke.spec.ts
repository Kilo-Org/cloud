import path from 'node:path';
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { writeBrowserCases } from '../../src/lib/kfactory/m0-smoke/report';
import type { SmokeCaseResult } from '../../src/lib/kfactory/m0-smoke/types';
import {
  DESKTOP_VIEWPORT,
  checkCrossWorkspaceViewer,
  checkDeniedActorViewer,
  checkWorkspaceViewer,
  loadBrowserManifest,
  recordBrowserCase,
  workspacesForActor,
} from './browser-checks';
import { trackKFactoryApiWrites } from '../kfactory-viewer/fixture';

test.describe.configure({ mode: 'serial' });

const reportDir = path.resolve(
  process.cwd(),
  process.env.KFACTORY_M0_REPORT_DIR ?? 'test-results/kfactory-m0-smoke'
);
const screenshotDir = path.join(reportDir, 'browser');
const baseUrl = process.env.KFACTORY_M0_BASE_URL ?? 'https://app.kilo.ai';
const manifest = loadBrowserManifest(reportDir);
const cases: SmokeCaseResult[] = [];

function storageStateForActor(key: string): string {
  const file = process.env[`KFACTORY_M0_STORAGE_${key.toUpperCase()}_FILE`]?.trim();
  if (!file) {
    throw new Error(`Missing KFACTORY_M0_STORAGE_${key.toUpperCase()}_FILE`);
  }
  return file;
}

async function openActorContext(
  browser: Browser,
  storageKey: string
): Promise<{ context: BrowserContext; page: Page; writes: string[] }> {
  const context = await browser.newContext({
    baseURL: baseUrl,
    storageState: storageStateForActor(storageKey),
    viewport: DESKTOP_VIEWPORT,
  });
  const page = await context.newPage();
  const writes = trackKFactoryApiWrites(context);
  return { context, page, writes };
}

test.afterAll(() => {
  writeBrowserCases(reportDir, cases);
});

for (const actor of [
  { prefix: 'a' as const, storageKey: 'a', lightWorkspaceSuffixes: [] as string[] },
  { prefix: 'b' as const, storageKey: 'b', lightWorkspaceSuffixes: ['-x'] },
]) {
  test(`actor ${actor.prefix.toUpperCase()} reads manifest workspaces in the deployed viewer`, async ({
    browser,
  }) => {
    const workspaces = workspacesForActor(manifest, actor.prefix);
    expect(workspaces.length).toBeGreaterThan(0);
    const { context, page, writes } = await openActorContext(browser, actor.storageKey);
    try {
      for (const workspace of workspaces) {
        await recordBrowserCase(
          cases,
          {
            id: `browser.${actor.prefix}.${workspace.workspaceKey}`,
            area: 'viewer',
            title: `Actor ${actor.prefix.toUpperCase()} reads ${workspace.workspaceKey} in the deployed viewer`,
            expected:
              'sidebar placement, manifest prompts/documents/handoffs/messages/journal, hard reload and read-only viewer verified',
          },
          () =>
            checkWorkspaceViewer({
              page,
              baseUrl,
              manifest,
              workspace,
              screenshotDir,
              light: actor.lightWorkspaceSuffixes.some(suffix =>
                workspace.workspaceKey.endsWith(suffix)
              ),
            })
        );
      }
      await recordBrowserCase(
        cases,
        {
          id: `browser.${actor.prefix}.cross-workspace`,
          area: 'viewer',
          title: `Actor ${actor.prefix.toUpperCase()} cannot open denied workspace deep links`,
          expected: 'denied task deep links show a non-disclosing state without manifest content',
        },
        async () => {
          let checked = 0;
          for (const workspace of workspaces) {
            if (actor.prefix === 'b' && workspace.workspaceKey === 'b-personal') {
              await checkCrossWorkspaceViewer({
                page,
                baseUrl,
                manifest,
                workspace,
                screenshotDir,
                deniedOrgPaths: [`/organizations/${manifest.organizations.y}/kfactory`],
              });
              checked += 2;
              continue;
            }
            const result = await checkCrossWorkspaceViewer({
              page,
              baseUrl,
              manifest,
              workspace,
              screenshotDir,
            });
            checked += Number(result.details?.checked ?? 0);
          }
          return {
            actual: `verified ${checked} denied cross-workspace paths for actor ${actor.prefix.toUpperCase()}`,
            details: { checked },
          };
        }
      );
      expect(writes).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

test('ungranted account cannot open the deployed viewer while ordinary Cloud pages load', async ({
  browser,
}) => {
  const { context, page, writes } = await openActorContext(browser, 'ungranted');
  try {
    await recordBrowserCase(
      cases,
      {
        id: 'browser.ungranted.denied',
        area: 'viewer',
        title: 'Ungranted member is denied the viewer and navigation entry',
        expected:
          'no KFactory sidebar or popup entry; personal, task and organization viewer routes denied without content leaks',
      },
      () =>
        checkDeniedActorViewer({
          page,
          baseUrl,
          manifest,
          screenshotDir,
        })
    );
    expect(writes).toEqual([]);
  } finally {
    await context.close();
  }
});

const superadminWorkspaces = workspacesForActor(manifest, 'superadmin');
test('superadmin workspaces read the deployed viewer', async ({ browser }) => {
  test.skip(
    superadminWorkspaces.length === 0,
    'no superadmin workspaces are present in the manifest'
  );
  const { context, page, writes } = await openActorContext(browser, 'superadmin');
  try {
    for (const workspace of superadminWorkspaces) {
      await recordBrowserCase(
        cases,
        {
          id: `browser.superadmin.${workspace.workspaceKey}`,
          area: 'viewer',
          title: `Superadmin reads ${workspace.workspaceKey} in the deployed viewer`,
          expected: 'sidebar placement, manifest content and read-only viewer verified',
        },
        () =>
          checkWorkspaceViewer({
            page,
            baseUrl,
            manifest,
            workspace,
            screenshotDir,
          })
      );
    }
    expect(writes).toEqual([]);
  } finally {
    await context.close();
  }
});
