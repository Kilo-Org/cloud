import { expect, test, type Page } from '@playwright/test';

const sessionId = 'ses_model_recovery';
const workspaceId = 'workspace_00000000-0000-4000-8000-000000000001';
const saved = { id: 'test/saved', name: 'Saved test model' };
const replacement = { id: 'test/replacement', name: 'Replacement test model' };
const draft = 'Review the changes';

const success = (data: unknown) => ({ result: { data } });
const failure = (message: string, code: 'BAD_REQUEST' | 'INTERNAL_SERVER_ERROR') => ({
  error: {
    message,
    code: code === 'BAD_REQUEST' ? -32600 : -32603,
    data: { code, httpStatus: code === 'BAD_REQUEST' ? 400 : 500 },
  },
});

async function mountChat(page: Page, { removeAtSend }: { removeAtSend: boolean }) {
  const sessionResponse = await page.request.get('/api/auth/session');
  const auth = await sessionResponse.json();
  if (typeof auth.user?.id !== 'string') throw new Error('Local test user is not signed in');
  await page.context().addCookies([
    {
      name: 'cloud-agent-models',
      url: new URL(sessionResponse.url()).origin,
      value: encodeURIComponent(
        JSON.stringify({ u: auth.user.id, m: [{ i: saved.id, n: saved.name, v: [] }] })
      ),
    },
  ]);

  const checks: string[] = [];
  const sends: { model: string; prompt: string }[] = [];
  let rejected = false;
  const { promise: refreshGate, resolve: failRefresh } = Promise.withResolvers<void>();
  const now = Date.now();
  const timestamp = new Date(now).toISOString();
  const runtimeState = {
    sessionId: workspaceId,
    model: saved.id,
    mode: 'code',
    githubRepo: 'example/model-recovery',
    initiatedAt: now,
    preparedAt: now,
  };
  const row = {
    session_id: sessionId,
    cloud_agent_session_id: workspaceId,
    organization_id: null,
    title: 'Model recovery test',
    created_on_platform: 'cloud-agent-web',
    version: 2,
    created_at: timestamp,
    updated_at: timestamp,
    status: 'idle',
    status_updated_at: timestamp,
    git_url: 'https://github.com/example/model-recovery.git',
    git_branch: 'main',
    runtimeState,
  };
  await page.routeWebSocket('**/api/user/web', () => {});
  await page.routeWebSocket(/\/stream\?/, socket => {
    if (new URL(socket.url()).searchParams.get('sandboxStatus') === 'true') return;
    socket.send(
      JSON.stringify({
        eventId: 1,
        sessionId: workspaceId,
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
    const paths = url.pathname.split('/api/trpc/')[1].split(',');
    const batch = url.searchParams.get('batch') === '1';
    const input =
      request.method() === 'GET'
        ? JSON.parse(url.searchParams.get('input') ?? '{}')
        : request.postDataJSON();
    const results = await Promise.all(
      paths.map(async (path, index) => {
        const args = (batch ? input?.[index] : input) ?? {};
        switch (path) {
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
              kiloSessionId: sessionId,
              title: row.title,
              gitUrl: row.git_url,
              upstreamBranch: row.git_branch,
              createdOnPlatform: row.created_on_platform,
            });
          case 'cloudAgentNext.getSessionMessagesPage':
            return success({
              kind: 'success',
              info: { id: sessionId, title: row.title },
              messages: [],
              nextCursor: null,
              omittedItemCount: 0,
              updateCursor: 0,
            });
          case 'cloudAgentNext.listWorkspaceArtifacts':
            return success({ revision: 0, entries: [] });
          case 'cloudAgentNext.getPreviewOptions':
            return success({ enabled: false });
          case 'models.selectorList': {
            const model = args.cloudAgentSelectedModel;
            if (model) checks.push(model);
            if (rejected && model === saved.id) {
              await refreshGate;
              return failure('Test catalog fetch failed', 'INTERNAL_SERVER_ERROR');
            }
            const data = removeAtSend && !rejected ? [saved, replacement] : [replacement];
            return success({
              data,
              cloudAgentModelAvailable: data.some(option => option.id === model),
            });
          }
          case 'cloudAgentNext.sendMessage': {
            const { model, prompt } = args.payload;
            sends.push({ model, prompt });
            if (removeAtSend && model === saved.id) {
              rejected = true;
              return failure(
                'Selected model is not available for this cloud agent session',
                'BAD_REQUEST'
              );
            }
            return success({ messageId: 'msg_model_recovery', delivery: 'sent' });
          }
          default: {
            const upstream = new URL(`/api/trpc/${path}`, url.origin);
            if (request.method() === 'GET')
              upstream.searchParams.set('input', JSON.stringify(args));
            try {
              const response = await route.fetch({
                url: upstream.toString(),
                ...(request.method() === 'POST' ? { postData: JSON.stringify(args) } : {}),
              });
              return response.json();
            } catch {
              return failure('Test fixture prerequisite failed', 'INTERNAL_SERVER_ERROR');
            }
          }
        }
      })
    );
    await route.fulfill({ json: batch ? results : results[0] });
  });
  await page.goto(`/cloud/chat?sessionId=${sessionId}`, { waitUntil: 'domcontentloaded' });
  return { checks, sends, failRefresh };
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

for (const removeAtSend of [false, true]) {
  test(
    removeAtSend
      ? 'a launch rejection restores the draft and blocks sends during and after a failed refresh'
      : 'a missing saved model blocks the draft without opening the picker',
    async ({ page }) => {
      const { checks, sends, failRefresh } = await mountChat(page, { removeAtSend });
      const input = page.getByPlaceholder('Ask anything…');
      const send = page.getByRole('button', { name: 'Send message' });
      const picker = page
        .locator('button[role=combobox]')
        .filter({ hasText: /Select a model|Saved test model/ });
      await expect.poll(() => checks).toContain(saved.id);
      await expect(picker).toHaveAttribute('aria-expanded', 'false');
      await input.fill(draft);

      if (removeAtSend) {
        await send.click();
        await expect
          .poll(() => checks.filter(model => model === saved.id).length)
          .toBeGreaterThan(1);
        await expect(send).toBeDisabled();
        await expect(input).toHaveValue(draft);
        await input.press('Enter');
        expect(sends).toEqual([{ model: saved.id, prompt: draft }]);
        failRefresh();
        await expect(
          page.getByText('The model list did not load. Retry to check the selected model.')
        ).toBeVisible({ timeout: 15_000 });
        await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeEnabled();
      } else {
        await expect(
          page.getByText('This model is no longer available. Select a different model.')
        ).toBeVisible();
      }
      await expect(send).toBeDisabled();
      await input.press('Enter');
      await expect(input).toHaveValue(draft);
      expect(sends).toHaveLength(removeAtSend ? 1 : 0);

      await picker.click();
      await page.getByText(replacement.name, { exact: true }).click();
      await send.click();
      await expect.poll(() => sends.at(-1)).toEqual({ model: replacement.id, prompt: draft });
      await expect(input).toHaveValue('');
    }
  );
}
