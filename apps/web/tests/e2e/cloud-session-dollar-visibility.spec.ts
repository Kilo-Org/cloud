import { expect } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { fixtureAssistant } from '@/components/cloud-agent-next/assistant-ui/__fixtures__/transcript';
import type { StoredMessage } from '@/components/cloud-agent-next/types';
import { permissionPolicyTest as test } from './organization-permission-policy-fixture';
import { signInAs } from '../uts/session';

const baseTime = Date.parse('2026-08-28T12:00:00Z');
const baseTimestamp = new Date(baseTime).toISOString();

type SessionFixture = {
  id: string;
  title: string;
  organizationId: string | null;
  kind: 'hosted' | 'remote' | 'legacy';
  cloudId: string | null;
};

type RpcResult =
  | { result: { data: unknown } }
  | { error: { message: string; code: number; data: { code: string; httpStatus: number } } };

const success = (data: unknown): RpcResult => ({ result: { data } });
const failure = (code: string): RpcResult => ({
  error: {
    message: 'Fixture error',
    code: -32603,
    data: { code, httpStatus: code === 'NOT_FOUND' ? 404 : 500 },
  },
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withPermissionPolicyMaxAge(payload: unknown, maxAgeSeconds: number): unknown {
  if (!isRecord(payload) || !isRecord(payload.result) || !isRecord(payload.result.data)) {
    return payload;
  }
  return {
    ...payload,
    result: {
      ...payload.result,
      data: { ...payload.result.data, max_age_seconds: maxAgeSeconds },
    },
  };
}

function sessionRow(session: SessionFixture) {
  return {
    session_id: session.id,
    cloud_agent_session_id: session.cloudId,
    title: session.title,
    organization_id: session.organizationId,
    created_on_platform: session.kind === 'remote' ? 'cli' : 'cloud-agent-web',
    created_at: baseTimestamp,
    updated_at: baseTimestamp,
    version: 2,
    git_url: 'https://github.com/example/dollar-visibility.git',
    git_branch: 'main',
    parent_session_id: null,
    status: 'idle',
    status_updated_at: baseTimestamp,
    total_cost_microdollars: 1_250_000,
    associatedPr: null,
    runtimeState:
      session.kind === 'hosted' && session.cloudId
        ? {
            sessionId: session.cloudId,
            mode: 'code',
            model: 'trial/model',
            githubRepo: 'example/dollar-visibility',
            initiatedAt: baseTime - 1000,
            preparedAt: baseTime - 1000,
          }
        : null,
  };
}

function sessionPromptText(sessionId: string) {
  return `Show the session costs for ${sessionId}.`;
}

function transcriptMessages(sessionId: string): StoredMessage[] {
  const assistantId = 'msg_assistant_cost';
  const userId = 'msg_user_cost';
  const userMessage: StoredMessage = {
    info: {
      id: userId,
      sessionID: sessionId,
      role: 'user',
      time: { created: baseTime - 1000 },
      agent: 'code',
      model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
    },
    parts: [
      {
        id: 'prt_user_cost',
        sessionID: sessionId,
        messageID: userId,
        type: 'text',
        text: sessionPromptText(sessionId),
      },
    ],
  };
  return [
    userMessage,
    fixtureAssistant(
      assistantId,
      [
        {
          id: 'prt_cost_text',
          sessionID: sessionId,
          messageID: assistantId,
          type: 'text',
          text: `Dollar visibility transcript content for ${sessionId}`,
        },
      ],
      {
        sessionID: sessionId,
        parentID: userId,
        modelID: 'claude-sonnet-4',
        providerID: 'anthropic',
        cost: 1.25,
        tokens: {
          input: 1_234_567,
          output: 89,
          reasoning: 7,
          cache: { read: 12_345, write: 6_789 },
        },
      }
    ),
  ];
}

const sessionCharges = {
  amountMicrodollars: 660_000,
  seconds: 1860,
  scope: 'session',
  runs: [
    {
      startedAt: baseTimestamp,
      stoppedAt: null,
      running: true,
      instance: 'standard-3',
      rateCentsPerSecond: 0.018,
      seconds: 1200,
      amountMicrodollars: 399_600,
    },
  ],
  earlierRuns: null,
};

function sandboxSnapshot(now: number) {
  return {
    status: 'active',
    provider: 'Cloudflare Containers',
    observedAt: now,
    detailCode: 'sandbox_ready',
    inactivityTimeoutMs: 300_000,
    estimatedSleepAt: now + 180_000,
    runtime: {
      sandboxType: 'containers-standard-3',
      kiloCliVersion: '7.4.20',
      wrapperVersion: '2.4.0',
      startedAt: now - 600_000,
      stoppedAt: null,
    },
  };
}

async function mountSessionPage(
  page: Page,
  options: {
    sessions: SessionFixture[];
    legacyMessages?: unknown[];
    policyDelay?: Promise<void>;
    policyMaxAgeSeconds?: number;
  }
) {
  const { sessions, legacyMessages = [] } = options;
  let policyDelay: Promise<void> | null = options.policyDelay ?? null;
  const policyMaxAgeSeconds: number | undefined = options.policyMaxAgeSeconds;
  let policyFails = false;
  let policyRequestCount = 0;
  await page.routeWebSocket('**', async socket => {
    const url = new URL(socket.url());
    if (url.pathname !== '/stream') {
      if (url.pathname !== '/api/user/web') socket.connectToServer();
      return;
    }
    const cloudId = url.searchParams.get('cloudAgentSessionId');
    if (!cloudId) return;
    if (url.searchParams.get('sandboxStatus') === 'true') {
      const now = await page.evaluate(() => Date.now());
      socket.send(
        JSON.stringify({
          eventId: 0,
          executionId: '',
          sessionId: cloudId,
          streamEventType: 'cloud.sandbox.status',
          timestamp: new Date(now).toISOString(),
          data: sandboxSnapshot(now),
        })
      );
      return;
    }
    socket.send(
      JSON.stringify({
        eventId: 1,
        sessionId: cloudId,
        streamEventType: 'connected',
        timestamp: baseTimestamp,
        data: { sessionStatus: { type: 'idle' }, cloudStatus: { type: 'ready' } },
      })
    );
  });
  await page.route('**/api/cloud-agent-next/sessions/stream-ticket', route =>
    route.fulfill({
      json: { ticket: 'controlled-browser-ticket', expiresAt: baseTime / 1000 + 3600 },
    })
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
      paths.map(async (procedure, index): Promise<RpcResult> => {
        const args = (batch ? input?.[index] : input) ?? {};
        if (procedure === 'organizations.effectivePolicies.getPermissionPolicy') {
          policyRequestCount += 1;
          const maxAgeForRequest = policyMaxAgeSeconds;
          const failForRequest = policyFails;
          const delayForRequest = policyDelay;
          if (delayForRequest) await delayForRequest;
          if (failForRequest) return failure('INTERNAL_SERVER_ERROR');
          const upstreamUrl = new URL(`/api/trpc/${procedure}`, url.origin);
          if (request.method() === 'GET') {
            upstreamUrl.searchParams.set('input', JSON.stringify(args));
          }
          const response = await route.fetch({
            url: upstreamUrl.toString(),
            ...(request.method() === 'POST' ? { postData: JSON.stringify(args) } : {}),
          });
          const payload: unknown = await response.json();
          return (
            maxAgeForRequest !== undefined
              ? withPermissionPolicyMaxAge(payload, maxAgeForRequest)
              : payload
          ) as RpcResult;
        }
        if (procedure === 'cliSessionsV2.list' || procedure === 'cliSessionsV2.search') {
          return success({
            cliSessions: sessions.filter(s => s.kind !== 'legacy').map(sessionRow),
            total: sessions.filter(s => s.kind !== 'legacy').length,
          });
        }
        if (procedure === 'cliSessionsV2.recentRepositories') return success({ repositories: [] });
        if (procedure === 'kiloPass.getSidebarPromoEligibility')
          return success({ showPromoBanner: false });
        if (procedure === 'activeSessions.list')
          return success({
            sessions: sessions
              .filter(s => s.kind === 'remote')
              .map(s => ({
                id: s.id,
                status: 'idle',
                title: s.title,
                connectionId: 'controlled-remote',
              })),
          });
        if (procedure === 'activeSessions.createWebTicket')
          return success({ token: 'controlled-web-ticket' });
        if (
          procedure === 'cliSessionsV2.getWithRuntimeState' ||
          procedure === 'cliSessionsV2.get'
        ) {
          const session = sessions.find(s => s.id === args.session_id && s.kind !== 'legacy');
          return session ? success(sessionRow(session)) : failure('NOT_FOUND');
        }
        if (procedure === 'cliSessionsV2.getSessionMessagesPage') {
          const session = sessions.find(s => s.id === args.session_id && s.kind !== 'legacy');
          if (!session) return failure('NOT_FOUND');
          return success({
            kiloSessionId: session.id,
            history: {
              messages: transcriptMessages(session.id),
              nextCursor: null,
              omittedItemCount: 0,
            },
          });
        }
        if (procedure === 'cliSessionsV2.getSessionMessages') {
          const session = sessions.find(s => s.id === args.session_id && s.kind !== 'legacy');
          if (!session) return failure('NOT_FOUND');
          return success({
            info: { id: session.id, title: session.title },
            messages: transcriptMessages(session.id),
          });
        }
        if (procedure.endsWith('cloudAgentNext.getSandboxStatus')) {
          const session = sessions.find(
            s => s.kind === 'hosted' && s.cloudId === args.cloudAgentSessionId
          );
          return session ? success(sandboxSnapshot(Date.now())) : failure('NOT_FOUND');
        }
        if (procedure.endsWith('cloudAgentNext.getSession')) {
          const session = sessions.find(
            s => s.kind === 'hosted' && s.cloudId === args.cloudAgentSessionId
          );
          if (!session) return failure('NOT_FOUND');
          const row = sessionRow(session);
          return success({
            ...(row.runtimeState ?? {}),
            kiloSessionId: session.id,
            userId: 'controlled-browser-user',
            orgId: session.organizationId ?? undefined,
            title: session.title,
            gitUrl: row.git_url,
            upstreamBranch: row.git_branch,
            createdOnPlatform: row.created_on_platform,
          });
        }
        if (procedure.endsWith('cloudAgentNext.getSessionMessagesPage')) {
          const session = sessions.find(s => s.kind === 'hosted' && s.cloudId === args.sessionId);
          if (!session) return failure('NOT_FOUND');
          return success({
            kind: 'success',
            info: { id: session.id, title: session.title },
            messages: transcriptMessages(session.id),
            nextCursor: null,
            omittedItemCount: 0,
            updateCursor: 0,
            totalCostMicrodollars: 1_250_000,
          });
        }
        if (procedure.endsWith('cloudAgentNext.listWorkspaceArtifacts'))
          return success({ revision: 0, entries: [] });
        if (procedure === 'cloudAgentNext.getPreviewOptions') return success({ enabled: false });
        if (procedure === 'cloudAgentNext.listPreviewServices')
          return success({ status: 'running', services: [] });
        if (procedure === 'cloudAgentNextFeedback.list') return success([]);
        if (procedure === 'computeBilling.rates')
          return success([{ instance: 'standard-3', hourlyUsd: 0.18, available: true }]);
        if (procedure === 'computeBilling.containerPolicy')
          return success({ policy: 'charged', admitted: true, billingMode: 'paid' });
        if (procedure === 'computeBilling.sessionCharges') return success(sessionCharges);
        if (procedure === 'cliSessions.get') {
          const session = sessions.find(s => s.id === args.session_id && s.kind === 'legacy');
          if (!session) return failure('NOT_FOUND');
          return success({
            session_id: session.id,
            organization_id: session.organizationId,
            title: session.title,
            created_at: baseTimestamp,
            git_url: null,
            last_model: 'trial/model',
            cloud_agent_session_id: null,
          });
        }
        if (procedure === 'cliSessions.getSessionMessages') {
          const session = sessions.find(s => s.id === args.session_id && s.kind === 'legacy');
          return session ? success({ messages: legacyMessages }) : failure('NOT_FOUND');
        }
        const upstreamUrl = new URL(`/api/trpc/${procedure}`, url.origin);
        if (request.method() === 'GET') upstreamUrl.searchParams.set('input', JSON.stringify(args));
        try {
          const response = await route.fetch({
            url: upstreamUrl.toString(),
            ...(request.method() === 'POST' ? { postData: JSON.stringify(args) } : {}),
          });
          return (await response.json()) as RpcResult;
        } catch {
          return failure('INTERNAL_SERVER_ERROR');
        }
      })
    );
    await route.fulfill({ json: batch ? results : results[0] });
  });
  return {
    policyRequestCount: () => policyRequestCount,
    setPolicyDelay: (value: Promise<void> | null) => {
      policyDelay = value;
    },
    setPolicyFailure: (value: boolean) => {
      policyFails = value;
    },
  };
}

async function waitForSessionContent(page: Page, sessionId: string) {
  await expect(page.getByText(sessionPromptText(sessionId), { exact: true })).toBeVisible({
    timeout: 60_000,
  });
}

async function openSession(page: Page, path: string, sessionId: string) {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'More options' })).toBeVisible({
    timeout: 60_000,
  });
  await waitForSessionContent(page, sessionId);
}

async function openSessionInfo(page: Page) {
  const trigger = page.getByRole('button', { name: 'More options' });
  const menuItem = page.getByRole('menuitem', { name: 'Session Info' });
  await expect(async () => {
    await trigger.click();
    await expect(menuItem).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await menuItem.click();
  const dialog = page.getByRole('dialog', { name: 'Session Information' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function expectNoVisibleOrAccessibleDollars(page: Page) {
  await expect.poll(async () => (await page.locator('body').innerText()).includes('$')).toBe(false);
  await expect(
    page.locator('[aria-label*="$"], [title*="$"], [aria-description*="$"]')
  ).toHaveCount(0);
  await expect(page.getByText(/\$\s*\d/)).toHaveCount(0);
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({
    path,
    animations: 'disabled',
    style: '[data-sonner-toaster] { visibility: hidden; }',
  });
  await testInfo.attach(name, { path, contentType: 'image/png' });
}

function hostedSession(title: string, organizationId: string | null): SessionFixture {
  return {
    id: `ses_e2e_dollar_${randomUUID().replaceAll('-', '')}`,
    title,
    organizationId,
    kind: 'hosted',
    cloudId: `workspace_${randomUUID()}`,
  };
}

function remoteSession(title: string, organizationId: string | null): SessionFixture {
  return {
    id: `ses_e2e_dollar_${randomUUID().replaceAll('-', '')}`,
    title,
    organizationId,
    kind: 'remote',
    cloudId: null,
  };
}

function legacySession(title: string, organizationId: string | null): SessionFixture {
  return {
    id: randomUUID(),
    title,
    organizationId,
    kind: 'legacy',
    cloudId: null,
  };
}

test.describe('Cloud web session dollar visibility', () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  test.skip(
    process.env.E2E_ORGANIZATION_PERMISSION_POLICY !== 'true',
    'Requires the isolated Enterprise permission policy E2E invocation.'
  );
  test.beforeEach(() => {
    test.setTimeout(120_000);
  });
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('hides restricted hosted session dollars while keeping tokens and compute rates hidden', async ({
    page,
    permissionFixture,
  }, testInfo) => {
    const { managed, member } = permissionFixture;
    await permissionFixture.attachDefaultClientConfiguration(managed.id, {
      hide_session_dollar_values: true,
    });
    const session = hostedSession('Restricted hosted session', managed.id);
    await mountSessionPage(page, { sessions: [session] });
    await signInAs(page.context(), member.email);
    await openSession(
      page,
      `/organizations/${managed.id}/cloud/chat?sessionId=${session.id}`,
      session.id
    );

    await expect(page.getByRole('button', { name: 'Session cost' })).toHaveCount(0);
    await expect
      .poll(async () => (await page.locator('body').innerText()).includes('$'))
      .toBe(false);
    await expectNoVisibleOrAccessibleDollars(page);

    const dialog = await openSessionInfo(page);
    await expect(dialog).toContainText('Model token usage.');
    await expect(dialog).toContainText('Main agent tokens');
    await expect(dialog).toContainText('1,234,567');
    await expect(dialog).toContainText('By model');
    await expect(dialog).toContainText('claude-sonnet-4');
    await expect(dialog).not.toContainText('Total cost');
    await expect(dialog).not.toContainText('Model cost');
    await expect(dialog).not.toContainText('Compute cost');
    await expect(dialog).not.toContainText('Compute charges');
    await expect(dialog).not.toContainText('$');
    await expect(dialog.getByRole('button', { name: /Retry/ })).toHaveCount(0);
    await capture(page, testInfo, 'restricted-hosted-session-info');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await expect(page.getByRole('button', { name: 'Sandbox status: Active' })).toBeVisible({
      timeout: 30_000,
    });
    await page.getByRole('button', { name: 'Sandbox status: Active' }).click();
    await expect(page.getByText('Compute at next start', { exact: true })).toHaveCount(0);
    await expectNoVisibleOrAccessibleDollars(page);
  });

  test('hides restricted remote CLI session dollars while keeping tokens visible', async ({
    page,
    permissionFixture,
  }, testInfo) => {
    const { managed, member } = permissionFixture;
    await permissionFixture.attachDefaultClientConfiguration(managed.id, {
      hide_session_dollar_values: true,
    });
    const session = remoteSession('Restricted remote CLI session', managed.id);
    await mountSessionPage(page, { sessions: [session] });
    await signInAs(page.context(), member.email);
    await openSession(
      page,
      `/organizations/${managed.id}/cloud/chat?sessionId=${session.id}`,
      session.id
    );

    await expect(page.getByRole('button', { name: 'Session cost' })).toHaveCount(0);
    await expectNoVisibleOrAccessibleDollars(page);
    const dialog = await openSessionInfo(page);
    await expect(dialog).toContainText('Model token usage.');
    await expect(dialog).toContainText('Main agent tokens');
    await expect(dialog).toContainText('1,234,567');
    await expect(dialog).not.toContainText('$');
    await expect(dialog).not.toContainText('Model cost');
    await expect(dialog).not.toContainText('Total cost');
    await capture(page, testInfo, 'restricted-remote-cli-session-info');
  });

  test('reveals costs after pending validation for a neutral managed organization', async ({
    page,
    permissionFixture,
  }, testInfo) => {
    const { managed, member } = permissionFixture;
    const session = hostedSession('Neutral managed session', managed.id);
    const gate = Promise.withResolvers<void>();
    const controls = await mountSessionPage(page, {
      sessions: [session],
      policyDelay: gate.promise,
    });
    await signInAs(page.context(), member.email);
    await openSession(
      page,
      `/organizations/${managed.id}/cloud/chat?sessionId=${session.id}`,
      session.id
    );

    await expect.poll(() => controls.policyRequestCount()).toBeGreaterThan(0);
    await expectNoVisibleOrAccessibleDollars(page);
    await expect(page.getByRole('button', { name: 'Session cost' })).toHaveCount(0);
    gate.resolve();
    await expect(page.getByRole('button', { name: /Session cost \$1\.25\./ })).toBeVisible({
      timeout: 30_000,
    });
    const dialog = await openSessionInfo(page);
    await expect(dialog).toContainText('Recorded costs in USD and model token usage.');
    await expect(dialog).toContainText('Total cost');
    await expect(dialog).toContainText('$1.91');
    await expect(dialog).toContainText('$1.25');
    await expect(dialog).toContainText('$0.66');
    await expect(dialog).toContainText('Main agent tokens');
    await expect(dialog).toContainText('1,234,567');
    await capture(page, testInfo, 'neutral-managed-session-info');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await expect(page.getByRole('button', { name: 'Sandbox status: Active' })).toBeVisible({
      timeout: 30_000,
    });
    await page.getByRole('button', { name: 'Sandbox status: Active' }).click();
    await expect(page.getByText('Compute at next start', { exact: true })).toBeVisible();
    await expect(page.getByText('~$0.18/hr', { exact: true })).toBeVisible();
  });

  test('keeps session costs for an organization without the policy and for personal sessions', async ({
    page,
    permissionFixture,
  }, testInfo) => {
    const { unmanaged, member } = permissionFixture;
    const organizationSession = hostedSession('Organization without policy session', unmanaged.id);
    const personalSession = hostedSession('Personal session', null);
    await mountSessionPage(page, { sessions: [organizationSession, personalSession] });
    await signInAs(page.context(), member.email);

    await openSession(
      page,
      `/organizations/${unmanaged.id}/cloud/chat?sessionId=${organizationSession.id}`,
      organizationSession.id
    );
    await expect(page.getByRole('button', { name: /Session cost \$1\.25\./ })).toBeVisible({
      timeout: 30_000,
    });
    const organizationDialog = await openSessionInfo(page);
    await expect(organizationDialog).toContainText('Total cost');
    await expect(organizationDialog).toContainText('$1.91');
    await expect(organizationDialog).toContainText('Compute cost');
    await capture(page, testInfo, 'flag-off-organization-session-info');
    await page.keyboard.press('Escape');

    await openSession(page, `/cloud/chat?sessionId=${personalSession.id}`, personalSession.id);
    await expect(page.getByRole('button', { name: /Session cost \$1\.25\./ })).toBeVisible({
      timeout: 30_000,
    });
    const personalDialog = await openSessionInfo(page);
    await expect(personalDialog).toContainText('Total cost');
    await expect(personalDialog).toContainText('$1.91');
    await capture(page, testInfo, 'personal-session-info');
  });

  test('hides expired neutral policy amounts until validation refreshes after a failure', async ({
    page,
    permissionFixture,
  }, testInfo) => {
    const { managed, member } = permissionFixture;
    const session = hostedSession('Expired policy session', managed.id);
    await page.clock.install({ time: new Date(baseTime) });
    const controls = await mountSessionPage(page, {
      sessions: [session],
      policyMaxAgeSeconds: 30,
    });
    await signInAs(page.context(), member.email);
    await openSession(
      page,
      `/organizations/${managed.id}/cloud/chat?sessionId=${session.id}`,
      session.id
    );

    await expect(page.getByRole('button', { name: /Session cost \$1\.25\./ })).toBeVisible({
      timeout: 30_000,
    });
    await expect.poll(() => controls.policyRequestCount()).toBe(1);

    const revalidationGate = Promise.withResolvers<void>();
    controls.setPolicyDelay(revalidationGate.promise);
    await page.clock.fastForward(30_500);
    await expect.poll(() => controls.policyRequestCount()).toBeGreaterThan(1);
    await expect(page.getByRole('button', { name: 'Session cost' })).toHaveCount(0);
    await expectNoVisibleOrAccessibleDollars(page);
    const dialog = await openSessionInfo(page);
    await expect(dialog).toContainText('Main agent tokens');
    await expect(dialog).toContainText('1,234,567');
    await expect(dialog).not.toContainText('$');
    await expect(dialog).not.toContainText('Total cost');
    await expect(dialog).not.toContainText('Compute cost');
    await capture(page, testInfo, 'expired-policy-session-info');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    controls.setPolicyDelay(null);
    revalidationGate.resolve();
    await expect(page.getByRole('button', { name: /Session cost \$1\.25\./ })).toBeVisible({
      timeout: 30_000,
    });
    const refreshedDialog = await openSessionInfo(page);
    await expect(refreshedDialog).toContainText('Total cost');
    await expect(refreshedDialog).toContainText('$1.91');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    const successfulRequests = controls.policyRequestCount();
    controls.setPolicyFailure(true);
    await page.clock.fastForward(30_500);
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await expect.poll(() => controls.policyRequestCount()).toBeGreaterThan(successfulRequests);
    await expect(page.getByRole('button', { name: 'Session cost' })).toHaveCount(0);
    await page.clock.fastForward(5_000);
    await expect(page.getByRole('button', { name: 'Session cost' })).toHaveCount(0);
    const failedRequests = controls.policyRequestCount();
    controls.setPolicyFailure(false);
    await page.clock.fastForward(60_000);
    await expect.poll(() => controls.policyRequestCount()).toBeGreaterThan(failedRequests);
    await expect(page.getByRole('button', { name: /Session cost \$1\.25\./ })).toBeVisible({
      timeout: 30_000,
    });
  });

  test('re-resolves visibility when switching organizations in the same page', async ({
    page,
    permissionFixture,
  }, testInfo) => {
    const { managed, unmanaged, member } = permissionFixture;
    await permissionFixture.attachDefaultClientConfiguration(managed.id, {
      hide_session_dollar_values: true,
    });
    const restricted = hostedSession('Restricted organization session', managed.id);
    const unrestricted = hostedSession('Unrestricted organization session', unmanaged.id);
    await permissionFixture.seedSession({
      userId: member.id,
      organizationId: managed.id,
      sessionId: restricted.id,
      title: restricted.title,
      cloudAgentSessionId: restricted.cloudId,
    });
    await permissionFixture.seedSession({
      userId: member.id,
      organizationId: unmanaged.id,
      sessionId: unrestricted.id,
      title: unrestricted.title,
      cloudAgentSessionId: unrestricted.cloudId,
    });
    await mountSessionPage(page, { sessions: [restricted, unrestricted] });
    await signInAs(page.context(), member.email);
    await openSession(
      page,
      `/organizations/${managed.id}/cloud/chat?sessionId=${restricted.id}`,
      restricted.id
    );

    const originalDocument = await page.evaluateHandle(() => document);
    await expectNoVisibleOrAccessibleDollars(page);

    await page.getByRole('button', { name: `${managed.name} Member`, exact: true }).click();
    await page.getByRole('menuitem', { name: `${unmanaged.name} Member`, exact: true }).click();
    await page.locator(`a[href="/organizations/${unmanaged.id}/cloud"]`).click();
    await page.getByText(unrestricted.title, { exact: true }).click();
    await expect(page).toHaveURL(
      `/organizations/${unmanaged.id}/cloud/chat?sessionId=${unrestricted.id}`
    );
    await waitForSessionContent(page, unrestricted.id);
    await expect(page.getByRole('button', { name: /Session cost \$1\.25\./ })).toBeVisible({
      timeout: 30_000,
    });
    expect(await originalDocument.evaluate(node => node === document)).toBe(true);
    await capture(page, testInfo, 'scope-switch-unrestricted');

    await page.getByRole('button', { name: `${unmanaged.name} Member`, exact: true }).click();
    await page.getByRole('menuitem', { name: `${managed.name} Member`, exact: true }).click();
    await page.locator(`a[href="/organizations/${managed.id}/cloud"]`).click();
    await page.getByText(restricted.title, { exact: true }).click();
    await expect(page).toHaveURL(
      `/organizations/${managed.id}/cloud/chat?sessionId=${restricted.id}`
    );
    await waitForSessionContent(page, restricted.id);
    await expect(page.getByRole('button', { name: 'Session cost' })).toHaveCount(0);
    await expectNoVisibleOrAccessibleDollars(page);
    const restrictedDialog = await openSessionInfo(page);
    await expect(restrictedDialog).toContainText('Main agent tokens');
    await expect(restrictedDialog).toContainText('1,234,567');
    await expect(restrictedDialog).not.toContainText('$');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await originalDocument.evaluate(node => node === document)).toBe(true);
    await capture(page, testInfo, 'scope-switch-restricted');
  });

  test('applies restricted visibility on a restored universal session path', async ({
    page,
    permissionFixture,
  }, testInfo) => {
    const { managed, member } = permissionFixture;
    await permissionFixture.attachDefaultClientConfiguration(managed.id, {
      hide_session_dollar_values: true,
    });
    const session: SessionFixture = {
      id: `ses_e2e_dollar_${randomUUID().replaceAll('-', '')}`,
      title: 'Restored restricted session',
      organizationId: managed.id,
      kind: 'hosted',
      cloudId: `workspace_${randomUUID()}`,
    };
    const sessionId = await permissionFixture.seedSession({
      userId: member.id,
      organizationId: managed.id,
      sessionId: session.id,
      title: 'Restored restricted session',
      cloudAgentSessionId: session.cloudId,
    });
    await mountSessionPage(page, { sessions: [session] });
    await signInAs(page.context(), member.email);
    await openSession(page, `/cloud/sessions/${sessionId}`, sessionId);

    await expect(page).toHaveURL(`/organizations/${managed.id}/cloud/chat?sessionId=${sessionId}`);
    await expect(page.getByRole('button', { name: 'Session cost' })).toHaveCount(0);
    await expectNoVisibleOrAccessibleDollars(page);
    const dialog = await openSessionInfo(page);
    await expect(dialog).toContainText('Main agent tokens');
    await expect(dialog).toContainText('1,234,567');
    await expect(dialog).not.toContainText('$');
    await capture(page, testInfo, 'restored-restricted-session-info');
  });

  test('hides legacy API request costs under restriction', async ({
    page,
    permissionFixture,
  }, testInfo) => {
    const { managed, member } = permissionFixture;
    await permissionFixture.attachDefaultClientConfiguration(managed.id, {
      hide_session_dollar_values: true,
    });
    const session = legacySession('Restricted legacy session', managed.id);
    await mountSessionPage(page, {
      sessions: [session],
      legacyMessages: [
        {
          ts: baseTime,
          type: 'say',
          say: 'api_req_started',
          metadata: { cost: 0.0123 },
          partial: false,
        },
      ],
    });
    await signInAs(page.context(), member.email);
    await page.goto(`/organizations/${managed.id}/cloud/chat?sessionId=${session.id}`, {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.getByRole('heading', { name: session.title })).toBeVisible({
      timeout: 60_000,
    });

    await expect(page.getByText('API Request', { exact: true })).toBeVisible();
    await expect(page.getByText('$0.0123')).toHaveCount(0);
    await expectNoVisibleOrAccessibleDollars(page);
    await capture(page, testInfo, 'restricted-legacy-session');
  });

  test('resolves neutral policy for inherited parent-organization members', async ({
    page,
    permissionFixture,
  }, testInfo) => {
    const { inheritedChild, admin } = permissionFixture;
    const session = hostedSession('Inherited member session', inheritedChild.id);
    await mountSessionPage(page, { sessions: [session] });
    await signInAs(page.context(), admin.email);
    await openSession(
      page,
      `/organizations/${inheritedChild.id}/cloud/chat?sessionId=${session.id}`,
      session.id
    );

    await expect(page.getByRole('button', { name: /Session cost \$1\.25\./ })).toBeVisible({
      timeout: 30_000,
    });
    const dialog = await openSessionInfo(page);
    await expect(dialog).toContainText('Total cost');
    await expect(dialog).toContainText('$1.91');
    await capture(page, testInfo, 'inherited-neutral-session-info');
  });

  test('keeps raw authorized session payloads and member scope checks unchanged', async ({
    page,
    browser,
    baseURL,
    permissionFixture,
  }) => {
    if (!baseURL) throw new Error('Playwright baseURL is required.');
    const { managed, member } = permissionFixture;
    await permissionFixture.attachDefaultClientConfiguration(managed.id, {
      hide_session_dollar_values: true,
    });
    const outsider = await permissionFixture.createOutsider('Dollar visibility outsider');
    const session: SessionFixture = {
      id: `ses_e2e_dollar_${randomUUID().replaceAll('-', '')}`,
      title: 'Raw payload session',
      organizationId: managed.id,
      kind: 'hosted',
      cloudId: `workspace_${randomUUID()}`,
    };
    const sessionId = await permissionFixture.seedSession({
      userId: member.id,
      organizationId: managed.id,
      sessionId: session.id,
      title: session.title,
      totalCostMicrodollars: 1_250_000,
      cloudAgentSessionId: session.cloudId,
    });
    await signInAs(page.context(), member.email);
    const readTrpc = async (procedure: string, input: unknown) => {
      const response = await page.request.get(
        `/api/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`
      );
      const text = await response.text();
      return { status: response.status(), text, body: JSON.parse(text) as unknown };
    };

    const sessionResponse = await readTrpc('cliSessionsV2.get', { session_id: sessionId });
    expect(sessionResponse.text).toContain('"total_cost_microdollars":1250000');
    expect(sessionResponse.text).toContain(`"organization_id":"${managed.id}"`);

    const policyResponse = await readTrpc('organizations.effectivePolicies.getPermissionPolicy', {
      organizationId: managed.id,
    });
    expect(policyResponse.text).toContain('"managed":true');
    expect(policyResponse.text).toContain('"hide_session_dollar_values":true');
    expect(policyResponse.text).toContain('"max_age_seconds":300');

    const outsiderContext = await browser.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
    });
    try {
      await signInAs(outsiderContext, outsider.email);
      const expectOutsiderDenied = async (
        response: { status(): number; text(): Promise<string> },
        forbiddenFragments: string[]
      ) => {
        expect([401, 403]).toContain(response.status());
        const text = await response.text();
        const body = JSON.parse(text) as {
          error?: { data?: { code?: string; httpStatus?: number } };
        };
        expect(['UNAUTHORIZED', 'FORBIDDEN']).toContain(body.error?.data?.code);
        expect([401, 403]).toContain(body.error?.data?.httpStatus);
        for (const fragment of forbiddenFragments) {
          expect(text).not.toContain(fragment);
        }
      };
      await expectOutsiderDenied(
        await outsiderContext.request.get(
          `/api/trpc/organizations.effectivePolicies.getPermissionPolicy?input=${encodeURIComponent(JSON.stringify({ organizationId: managed.id }))}`
        ),
        ['hide_session_dollar_values', '"managed":true']
      );
      await expectOutsiderDenied(
        await outsiderContext.request.get(
          `/api/trpc/cliSessionsV2.get?input=${encodeURIComponent(JSON.stringify({ session_id: sessionId }))}`
        ),
        ['total_cost_microdollars', `"organization_id":"${managed.id}"`]
      );
    } finally {
      await outsiderContext.close();
    }
  });
});
