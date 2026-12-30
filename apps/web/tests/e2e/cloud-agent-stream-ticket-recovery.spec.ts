import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { UTS_AUTHORIZE_PATH, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { createE2eUser, signInAs } from '../uts/session';

const sessionId = 'ses_stream_ticket_recovery';
const workspaceId = 'workspace_00000000-0000-4000-8000-000000000002';

const success = (data: unknown) => ({ result: { data } });
const failure = (code: string, httpStatus = 500) => ({
  error: {
    message: 'Test fixture refusal',
    code: -32603,
    data: { code, httpStatus },
  },
});

/**
 * A chat whose stream, ticket and tRPC calls are entirely controlled by the
 * test. The ticket handler can refuse mints so the client's reconnect path is
 * observed without a real sandbox or browser session.
 */
async function mountChat(page: Page) {
  const now = Date.now();
  const timestamp = new Date(now).toISOString();
  const runtimeState = {
    sessionId: workspaceId,
    model: 'kilo-auto/efficient',
    mode: 'code',
    githubRepo: 'example/stream-ticket-recovery',
    initiatedAt: now,
    preparedAt: now,
  };
  const row = {
    session_id: sessionId,
    cloud_agent_session_id: workspaceId,
    organization_id: null,
    title: 'Stream ticket recovery',
    created_on_platform: 'cloud-agent-web',
    version: 2,
    created_at: timestamp,
    updated_at: timestamp,
    status: 'idle',
    status_updated_at: timestamp,
    git_url: 'https://github.com/example/stream-ticket-recovery.git',
    git_branch: 'main',
    runtimeState,
  };

  let ticketMode: 'accept' | 'refuse' = 'accept';
  let ticketRequests = 0;
  const streamTickets: string[] = [];
  const streamSockets: WebSocketRoute[] = [];

  await page.routeWebSocket('**/api/user/web', () => {});
  await page.routeWebSocket(/\/stream\?/, socket => {
    const url = new URL(socket.url());
    if (url.searchParams.get('sandboxStatus') === 'true') return;
    streamTickets.push(url.searchParams.get('ticket') ?? '');
    streamSockets.push(socket);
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
  await page.route('**/api/cloud-agent-next/sessions/stream-ticket', route => {
    ticketRequests += 1;
    if (ticketMode === 'refuse') {
      return route.fulfill({ status: 401, json: { error: 'Unauthorized' } });
    }
    return route.fulfill({
      json: { ticket: `controlled-ticket-${ticketRequests}`, expiresAt: Date.now() / 1000 + 3600 },
    });
  });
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
          case 'cloudAgentNext.reportChatStreamTicketFailure':
            return success(undefined);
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
              return failure('FIXTURE_PREREQUISITE_FAILED');
            }
          }
        }
      })
    );
    await route.fulfill({ json: batch ? results : results[0] });
  });

  await page.goto(`/cloud/chat?sessionId=${sessionId}`, { waitUntil: 'domcontentloaded' });

  return {
    streamTickets,
    streamSockets,
    ticketRequests: () => ticketRequests,
    refuseTickets() {
      ticketMode = 'refuse';
    },
    acceptTickets() {
      ticketMode = 'accept';
    },
    /** A live event on the current chat socket, proving the stream is current. */
    sendQuestion(question: string) {
      const socket = streamSockets.at(-1);
      if (!socket) throw new Error('Missing chat stream socket');
      socket.send(
        JSON.stringify({
          eventId: 2,
          executionId: 'exec-1',
          sessionId: workspaceId,
          streamEventType: 'kilocode',
          timestamp: new Date().toISOString(),
          data: {
            type: 'question.asked',
            properties: {
              id: 'recovered-question',
              sessionID: sessionId,
              questions: [{ question, header: 'Live check', options: [] }],
            },
          },
        })
      );
    },
  };
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a refused mint never upgrades with the stale ticket and signing in returns to the same live chat', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const chat = await mountChat(page);
  await expect(page.getByRole('button', { name: 'More options' })).toBeVisible({
    timeout: 15_000,
  });
  await expect.poll(() => chat.streamSockets.length, { timeout: 15_000 }).toBe(1);
  const firstTicket = chat.streamTickets[0];
  expect(firstTicket).toBeTruthy();

  // The browser session ended: every mint now answers 401.
  chat.refuseTickets();
  await chat.streamSockets[0]?.close({ code: 1006, reason: 'network lost' });

  const notice = page.getByRole('alert').filter({ hasText: 'Your sign-in ended' });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole('link', { name: 'Sign in again' })).toHaveAttribute(
    'href',
    `/users/sign_in?callbackPath=${encodeURIComponent(`/cloud/chat?sessionId=${sessionId}`)}`
  );

  // A refused mint must not open a socket with the ticket it could not replace,
  // and it must have been attempted more than the initial mint.
  expect(chat.streamTickets).toEqual([firstTicket]);
  expect(chat.ticketRequests()).toBeGreaterThan(1);

  // Follow the action as a browser whose session ended: it reaches the UTS sign-in.
  await page.context().clearCookies();
  await notice.getByRole('link', { name: 'Sign in again' }).click();
  await page.waitForURL(
    url => url.origin === UTS_ENDPOINTS.development.issuer && url.pathname === UTS_AUTHORIZE_PATH
  );
  // The fake UTS has no sign-in pages, so the new session is created directly and the browser
  // returns to this chat. After it, mints answer with a fresh ticket and live updates resume.
  chat.acceptTickets();
  await signInAs(page.context(), await createE2eUser('test-e2e-stream'));
  await page.goto(`/cloud/chat?sessionId=${sessionId}`);
  await page.waitForURL(
    url => url.pathname === '/cloud/chat' && url.searchParams.get('sessionId') === sessionId,
    { timeout: 45_000 }
  );
  await expect(page.getByRole('button', { name: 'More options' })).toBeVisible({
    timeout: 15_000,
  });
  await expect.poll(() => chat.streamSockets.length, { timeout: 20_000 }).toBe(2);
  expect(chat.streamTickets[1]).not.toBe(firstTicket);
  await expect(notice).toBeHidden();

  // A live event on the new socket renders in the same chat.
  chat.sendQuestion('Live after sign-in?');
  await expect(page.getByText('Live after sign-in?')).toBeVisible();
});
