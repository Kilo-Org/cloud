import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

const SESSION_ID = 'ses_auto_model_preview';
const WORKSPACE_ID = 'workspace_00000000-0000-4000-8000-000000000042';
const PROMPT = 'Refactor the authentication helper to handle expired tokens and add tests.';
const SCREENSHOT_DIR = process.env.AUTO_MODEL_PREVIEW_SCREENSHOT_DIR;

const MODELS = [
  {
    id: 'kilo-auto/efficient',
    name: 'Auto Efficient',
    created: 1_767_225_600,
    description: 'Balances quality and cost automatically.',
    architecture: {
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
      tokenizer: 'other',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 200_000,
  },
  {
    id: 'kilo-auto/frontier',
    name: 'Auto Frontier',
    created: 1_767_225_600,
    description: 'Routes to frontier models for demanding tasks.',
    architecture: {
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
      tokenizer: 'other',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 200_000,
  },
  {
    id: 'anthropic/claude-opus-4.6',
    name: 'Claude Opus 4.6',
    created: 1_767_225_600,
    description: 'Anthropic Claude Opus 4.6',
    architecture: {
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
      tokenizer: 'Claude',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0.000015', completion: '0.000075' },
    context_length: 200_000,
  },
  {
    id: 'anthropic/claude-sonnet-4.6',
    name: 'Claude Sonnet 4.6',
    created: 1_767_225_600,
    description: 'Anthropic Claude Sonnet 4.6',
    architecture: {
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
      tokenizer: 'Claude',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0.000003', completion: '0.000015' },
    context_length: 200_000,
  },
];

const success = (data: unknown) => ({ result: { data } });

type PreviewScenario = 'live' | 'unavailable' | 'missingAttributes';

function buildLivePreviewFixture(
  body: {
    prompt?: string;
    profile?: 'efficient' | 'frontier';
    currentModel?: { id?: string; variant?: string | null };
  },
  scenario: PreviewScenario
) {
  const prompt = (body.prompt ?? '').toLowerCase();
  const profile = body.profile ?? 'efficient';
  const currentId = body.currentModel?.id;

  if (prompt.includes('explain')) {
    return {
      profile,
      task: {
        category: 'Investigation · Codebase Understanding',
        summary: 'Explaining existing architecture, code paths, and runtime behavior.',
      },
      attributes: {
        contextComplexity: 'Small',
        reasoningComplexity: 'Low',
        risk: { level: 'low' as const },
        executionMode: 'Answer only',
        toolsRequired: false,
      },
      selection: {
        modelID: 'google/gemini-2.5-flash-lite',
        modelName: 'Gemini 2.5 Flash Lite',
        variant: null,
        rationale: null,
      },
      candidates: [
        {
          modelID: 'google/gemini-2.5-flash-lite',
          modelName: 'Gemini 2.5 Flash Lite',
          variant: null,
          estimatedCostUsd: 0.01,
          taskFit: 'meets_threshold' as const,
          benchmarkRuns: 64,
          predicted: true,
        },
        {
          modelID: 'anthropic/claude-sonnet-4.6',
          modelName: 'Claude Sonnet 4.6',
          variant: 'medium',
          estimatedCostUsd: 0.04,
          taskFit: 'meets_threshold' as const,
          benchmarkRuns: 48,
          predicted: false,
          ...(currentId === 'anthropic/claude-sonnet-4.6' ? { current: true } : {}),
        },
      ],
      comparisons: {
        status: 'available' as const,
        tableVersion: 'rt_2026_12_16',
        tableGeneratedAt: '2026-12-16T10:00:00.000Z',
      },
      recommendation: null,
      illustrative: false,
    };
  }

  return {
    profile,
    task: {
      category: 'Refactoring · Code Cleanup',
      summary: 'Improving existing code structure and test coverage while preserving behavior.',
    },
    attributes: {
      contextComplexity: 'Medium',
      reasoningComplexity: scenario === 'missingAttributes' ? null : 'Medium',
      risk: { level: 'high' as const },
      executionMode: 'Code change',
      toolsRequired: scenario === 'missingAttributes' ? null : true,
    },
    selection:
      scenario === 'unavailable'
        ? null
        : {
            modelID: 'anthropic/claude-sonnet-4.6',
            modelName: 'Claude Sonnet 4.6',
            variant: 'medium',
            rationale: null,
          },
    candidates:
      scenario === 'unavailable'
        ? []
        : [
            {
              modelID: 'anthropic/claude-sonnet-4.6',
              modelName: 'Claude Sonnet 4.6',
              variant: 'medium',
              estimatedCostUsd: 0.04,
              taskFit: 'meets_threshold' as const,
              benchmarkRuns: 48,
              predicted: true,
            },
            {
              modelID: 'anthropic/claude-opus-4.6',
              modelName: 'Claude Opus 4.6',
              variant: 'high',
              estimatedCostUsd: 0.16,
              taskFit: 'meets_threshold' as const,
              benchmarkRuns: 36,
              predicted: false,
              ...(currentId === 'anthropic/claude-opus-4.6' ? { current: true } : {}),
            },
            {
              modelID: 'google/gemini-2.5-flash',
              modelName: 'Gemini 2.5 Flash',
              variant: null,
              estimatedCostUsd: 0.01,
              taskFit: 'below_threshold' as const,
              benchmarkRuns: 52,
              predicted: false,
            },
          ],
    comparisons:
      scenario === 'unavailable'
        ? {
            status: 'unavailable' as const,
            reason: 'no_benchmark_numbers' as const,
          }
        : {
            status: 'available' as const,
            tableVersion: 'rt_2026_12_16',
            tableGeneratedAt: '2026-12-16T10:00:00.000Z',
          },
    recommendation: null,
    illustrative: false,
  };
}

async function maybeCapture(page: Page, filename: string, locatorSelector?: string) {
  if (!SCREENSHOT_DIR) return;
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true });
  const outputPath = path.join(SCREENSHOT_DIR, filename);
  if (locatorSelector) {
    await page.locator(locatorSelector).screenshot({ path: outputPath, animations: 'disabled' });
  } else {
    await page.screenshot({ path: outputPath, animations: 'disabled' });
  }
}

async function mountChat(
  page: Page,
  options: { modelId: string; modelName: string; scenario?: PreviewScenario }
) {
  const scenario = options.scenario ?? 'live';
  const sessionResponse = await page.request.get('/api/auth/session');
  const auth = await sessionResponse.json();
  if (typeof auth.user?.id !== 'string') throw new Error('Local test user is not signed in');

  await page.context().addCookies([
    {
      name: 'cloud-agent-models',
      url: new URL(sessionResponse.url()).origin,
      value: encodeURIComponent(
        JSON.stringify({
          u: auth.user.id,
          m: MODELS.map(m => ({ i: m.id, n: m.name, v: [] })),
        })
      ),
    },
  ]);

  let previewRequests = 0;
  const now = Date.now();
  const timestamp = new Date(now).toISOString();
  const runtimeState = {
    sessionId: WORKSPACE_ID,
    model: options.modelId,
    mode: 'code',
    githubRepo: 'Kilo-Org/cloud',
    initiatedAt: now,
    preparedAt: now,
  };
  const row = {
    session_id: SESSION_ID,
    cloud_agent_session_id: WORKSPACE_ID,
    organization_id: null,
    title: 'Auto Model preview session',
    created_on_platform: 'cloud-agent-web',
    version: 2,
    created_at: timestamp,
    updated_at: timestamp,
    status: 'idle',
    status_updated_at: timestamp,
    git_url: 'https://github.com/Kilo-Org/cloud.git',
    git_branch: 'main',
    runtimeState,
  };

  await page.routeWebSocket('**/api/user/web', () => {});
  await page.routeWebSocket(/\/stream\?/, socket => {
    if (new URL(socket.url()).searchParams.get('sandboxStatus') === 'true') return;
    socket.send(
      JSON.stringify({
        eventId: 1,
        sessionId: WORKSPACE_ID,
        streamEventType: 'connected',
        timestamp,
        data: { sessionStatus: { type: 'idle' }, cloudStatus: { type: 'ready' } },
      })
    );
  });
  await page.route('**/api/cloud-agent-next/sessions/stream-ticket', route =>
    route.fulfill({ json: { ticket: 'controlled-browser-ticket', expiresAt: now / 1000 + 3600 } })
  );

  await page.route('**/api/trpc/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const rawPath = url.pathname.split('/api/trpc/')[1] ?? '';
    const paths = rawPath.split(',');
    const batch = url.searchParams.get('batch') === '1';

    if (paths.length === 1 && paths[0] === 'models.autoModelPreview') {
      previewRequests += 1;
      expect(request.method()).toBe('POST');
      const body = (request.postDataJSON() ?? {}) as {
        prompt?: string;
        profile?: 'efficient' | 'frontier';
      };
      await route.fulfill({
        json: success(buildLivePreviewFixture(body, scenario)),
      });
      return;
    }

    const input =
      request.method() === 'GET'
        ? JSON.parse(url.searchParams.get('input') ?? '{}')
        : request.postDataJSON();

    const results = await Promise.all(
      paths.map(async (procPath, index) => {
        const args = (batch ? input?.[index] : input) ?? {};
        switch (procPath) {
          case 'cliSessionsV2.list':
          case 'cliSessionsV2.search':
            return success({ cliSessions: [row], total: 1 });
          case 'cliSessionsV2.get':
          case 'cliSessionsV2.getWithRuntimeState':
            return success(row);
          case 'cliSessionsV2.recentRepositories':
            return success({ repositories: [] });
          case 'activeSessions.list':
            return success({ sessions: [] });
          case 'activeSessions.createWebTicket':
            return success({ token: 'controlled-web-ticket' });
          case 'cloudAgentNext.getSession':
            return success({
              ...runtimeState,
              kiloSessionId: SESSION_ID,
              title: row.title,
              gitUrl: row.git_url,
              upstreamBranch: row.git_branch,
              createdOnPlatform: row.created_on_platform,
            });
          case 'cloudAgentNext.getSessionMessagesPage':
            return success({
              kind: 'success',
              info: { id: SESSION_ID, title: row.title },
              messages: [],
              nextCursor: null,
              omittedItemCount: 0,
              updateCursor: 0,
            });
          case 'cloudAgentNext.listWorkspaceArtifacts':
            return success({ revision: 0, entries: [] });
          case 'cloudAgentNext.getPreviewOptions':
            return success({ enabled: false });
          case 'cloudAgentNext.getWorktreeChanges':
            return success({ files: [] });
          case 'models.preferred':
            return success(['kilo-auto/efficient', 'kilo-auto/frontier']);
          case 'models.selectorList': {
            const selected = args.cloudAgentSelectedModel;
            return success({
              data: MODELS,
              ...(selected
                ? {
                    cloudAgentModelAvailable: MODELS.some(
                      m => m.id === selected || `kilo/${m.id}` === selected
                    ),
                  }
                : {}),
            });
          }
          case 'modelPreferences.get':
            return success({ lastSelected: options.modelId, favorites: [] });
          default: {
            const upstream = new URL(`/api/trpc/${procPath}`, url.origin);
            if (request.method() === 'GET') {
              upstream.searchParams.set('input', JSON.stringify(args));
            }
            const response = await route.fetch({
              url: upstream.toString(),
              ...(request.method() === 'POST' ? { postData: JSON.stringify(args) } : {}),
            });
            return response.json();
          }
        }
      })
    );

    await route.fulfill({ json: batch ? results : results[0] });
  });

  await page.goto(`/cloud/chat?sessionId=${SESSION_ID}`, { waitUntil: 'networkidle' });
  await page.locator('[data-action="auto-model-preview"]').waitFor({ state: 'visible' });
  await expect(page.getByRole('combobox').filter({ hasText: options.modelName })).toBeVisible({
    timeout: 10000,
  });
  return { previewRequests: () => previewRequests };
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('Cloud Chat composer previews live Auto Efficient classification, caches re-opens, and handles stale/collapse/Escape', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });

  const auto = await mountChat(page, {
    modelId: 'kilo-auto/efficient',
    modelName: 'Auto Efficient',
  });

  const trigger = page.locator('[data-action="auto-model-preview"]');
  const textarea = page.locator('textarea[placeholder="Ask anything…"]');
  const panel = page.locator('[data-component="auto-model-preview"]');

  // 1. Empty prompt: trigger is visible and disabled.
  await expect(trigger).toBeVisible();
  await expect(trigger).toBeDisabled();
  await expect(trigger).toContainText('Preview model');
  await maybeCapture(page, '01-chat-empty-prompt-disabled.png');

  // 2. Typing a prompt enables Preview model.
  await textarea.fill(PROMPT);
  await expect(trigger).toBeEnabled();
  await maybeCapture(page, '02-chat-prompt-ready-auto-efficient.png');

  // 3. Clicking opens the preview panel above the composer with live gateway data.
  await trigger.click();
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('auto-model-preview-task-title')).toHaveText(
    'Refactoring · Code Cleanup'
  );
  await expect(panel).toContainText('Auto Model preview');
  await expect(panel).toContainText('Additional attributes');
  await expect(panel).toContainText('High');
  await expect(panel).toContainText('Predicted selection · Auto Efficient');
  await expect(panel).toContainText('Claude Sonnet 4.6');
  await expect(panel).toContainText('Predicted');
  await expect(panel).toContainText('Avg. cost');
  await expect(panel).toContainText('~$0.04');
  await expect(panel).toContainText('~$0.16');
  await expect(panel).toContainText('Meets threshold');
  await expect(panel).toContainText('Below threshold');
  await expect(panel).toContainText('48 runs');
  await expect(panel).toContainText('Routing table built Dec 16, 2026 (UTC)');
  await expect(panel).toContainText('mean measured USD per benchmark case');
  await expect(panel).not.toContainText('Illustrative classification');
  await expect(panel.locator('table')).toHaveCount(1);
  expect(auto.previewRequests()).toBe(1);

  const geometry = await page.evaluate(() => {
    const previewRect = document
      .querySelector('[data-component="auto-model-preview"]')
      ?.getBoundingClientRect();
    const textareaRect = document.querySelector('textarea')?.getBoundingClientRect();
    return {
      previewBottom: previewRect?.bottom ?? 0,
      textareaTop: textareaRect?.top ?? 0,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
  expect(geometry.overflow).toBe(false);
  expect(geometry.previewBottom).toBeLessThanOrEqual(geometry.textareaTop + 1);
  await maybeCapture(page, '03-chat-preview-open-auto-efficient.png');

  // 4. Collapsing Additional attributes hides the attributes list.
  const attrsToggle = page.locator('[data-action="auto-model-preview-attributes"]');
  await expect(attrsToggle).toHaveAttribute('aria-expanded', 'true');
  await attrsToggle.click();
  await expect(attrsToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.locator('dl')).toHaveCount(0);
  await maybeCapture(page, '04-chat-preview-collapsed.png');
  await attrsToggle.click();
  await expect(attrsToggle).toHaveAttribute('aria-expanded', 'true');

  // 5. Editing the prompt shows stale notice; clicking Preview model refreshes.
  await textarea.fill('Explain how session inbox delivery works.');
  await expect(panel.locator('[data-state="stale"]')).toBeVisible();
  await trigger.click();
  await expect(page.getByTestId('auto-model-preview-task-title')).toHaveText(
    'Investigation · Codebase Understanding'
  );
  expect(auto.previewRequests()).toBe(2);

  // 6. Clearing prompt closes preview and disables trigger.
  await textarea.fill('');
  await expect(panel).toBeHidden();
  await expect(trigger).toBeDisabled();

  // 7. Re-entering prior prompt and toggling repeatedly serves from React Query cache (0 new POSTs).
  await textarea.fill(PROMPT);
  await expect(trigger).toBeEnabled();
  await trigger.click();
  await expect(panel).toBeVisible();
  await trigger.click();
  await expect(panel).toBeHidden();
  await trigger.click();
  await expect(panel).toBeVisible();
  expect(auto.previewRequests()).toBe(2);

  // Escape closes cleanly.
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});

test('Cloud Chat composer renders Unavailable when gateway returns model: null and Not available. for null attributes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });

  await mountChat(page, {
    modelId: 'kilo-auto/frontier',
    modelName: 'Auto Frontier',
    scenario: 'unavailable',
  });

  const trigger = page.locator('[data-action="auto-model-preview"]');
  const textarea = page.locator('textarea[placeholder="Ask anything…"]');
  const panel = page.locator('[data-component="auto-model-preview"]');

  await textarea.fill(PROMPT);
  await trigger.click();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Refactoring · Code Cleanup');
  await expect(panel).toContainText('Predicted selection · Auto Frontier');
  await expect(panel).toContainText('Unavailable');
  await expect(panel).toContainText('No eligible model is available');
  await expect(panel).toContainText('Candidate comparisons are unavailable for this preview.');
  await expect(panel.locator('table')).toHaveCount(0);
  await maybeCapture(page, '05-chat-preview-unavailable-selection.png');

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await mountChat(page, {
    modelId: 'kilo-auto/efficient',
    modelName: 'Auto Efficient',
    scenario: 'missingAttributes',
  });

  await page.locator('textarea[placeholder="Ask anything…"]').fill(PROMPT);
  await page.locator('[data-action="auto-model-preview"]').click();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Not available.');
  await maybeCapture(page, '06-chat-preview-missing-attrs.png');
});

test('New Session composer (/cloud) supports Auto Model preview cleanly on desktop and mobile', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });

  await page.routeWebSocket('**/api/user/web', () => {});
  await page.route('**/api/trpc/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const rawPath = url.pathname.split('/api/trpc/')[1] ?? '';
    const paths = rawPath.split(',');
    const batch = url.searchParams.get('batch') === '1';

    if (paths.length === 1 && paths[0] === 'models.autoModelPreview') {
      const body = (request.postDataJSON() ?? {}) as {
        prompt?: string;
        profile?: 'efficient' | 'frontier';
      };
      await route.fulfill({ json: success(buildLivePreviewFixture(body, 'live')) });
      return;
    }

    const input =
      request.method() === 'GET'
        ? JSON.parse(url.searchParams.get('input') ?? '{}')
        : request.postDataJSON();

    const results = await Promise.all(
      paths.map(async (procPath, index) => {
        const args = (batch ? input?.[index] : input) ?? {};
        switch (procPath) {
          case 'cloudAgentNext.checkEligibility':
            return success({ isEligible: true, accessLevel: 'full', balance: 25 });
          case 'cloudAgentNext.listGitHubRepositories':
            return success({
              integrationInstalled: true,
              repositories: [
                {
                  id: 'repo-1',
                  name: 'cloud',
                  fullName: 'Kilo-Org/cloud',
                  private: true,
                  platformIntegrationId: 'int-1',
                },
              ],
            });
          case 'cloudAgentNext.listGitLabRepositories':
            return success({ integrationInstalled: false, repositories: [] });
          case 'cliSessionsV2.recentRepositories':
            return success({ repositories: [] });
          case 'cliSessionsV2.list':
            return success({ cliSessions: [], total: 0 });
          case 'activeSessions.list':
            return success({ sessions: [] });
          case 'models.preferred':
            return success(['kilo-auto/efficient', 'kilo-auto/frontier']);
          case 'models.selectorList':
            return success({ data: MODELS });
          case 'modelPreferences.get':
            return success({ lastSelected: 'kilo-auto/efficient', favorites: [] });
          default: {
            const upstream = new URL(`/api/trpc/${procPath}`, url.origin);
            if (request.method() === 'GET') {
              upstream.searchParams.set('input', JSON.stringify(args));
            }
            const response = await route.fetch({
              url: upstream.toString(),
              ...(request.method() === 'POST' ? { postData: JSON.stringify(args) } : {}),
            });
            return response.json();
          }
        }
      })
    );

    await route.fulfill({ json: batch ? results : results[0] });
  });

  await page.goto('/cloud', { waitUntil: 'networkidle' });
  const trigger = page.locator('[data-action="auto-model-preview"]');
  const textarea = page.locator('textarea[placeholder="What would you like to do?"]');
  const panel = page.locator('[data-component="auto-model-preview"]');

  await expect(trigger).toBeVisible();
  await expect(trigger).toBeDisabled();
  await expect(page.getByText('Kilo-Org/cloud')).toBeVisible();

  await textarea.click();
  await textarea.fill(PROMPT);
  await expect(trigger).toBeEnabled();
  await trigger.click();

  await expect(panel).toBeVisible();
  await expect(page.getByTestId('auto-model-preview-task-title')).toHaveText(
    'Refactoring · Code Cleanup'
  );
  await maybeCapture(page, '07-new-session-preview-open.png');

  // Verify narrow mobile viewport (375px) has no horizontal overflow.
  await page.setViewportSize({ width: 375, height: 812 });
  const hasOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth
  );
  expect(hasOverflow).toBe(false);
  await maybeCapture(page, '08-mobile-new-session-preview-open.png');
});
