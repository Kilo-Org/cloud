import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { expect, test } from '@playwright/test';
import { FactoryWorkflowBindingSchema } from '@kilocode/uts-contracts';
import * as z from 'zod';

const browserPostPath = '/api/auth/kfactory/workflow-approval';
const handoffResult = z.object({
  status: z.string(),
  approvalUrl: z.string().optional(),
  grantId: z.uuid().optional(),
  organizationId: z.string().optional(),
  workflowRevision: z.number().optional(),
  factory: FactoryWorkflowBindingSchema.optional(),
});

test('approves and withdraws the same KFactory activation through native browser forms', async ({
  page,
  context,
  baseURL,
}, testInfo) => {
  const web = new URL(baseURL ?? '');
  if (web.protocol !== 'http:' || web.hostname !== 'localhost' || web.href !== `${web.origin}/`) {
    throw new Error(
      'KFactory approval browser coverage requires an isolated http://localhost origin'
    );
  }
  const deployment = process.env.FACTORY_WORKFLOW_DEV_DEPLOYMENT;
  const organizationId = process.env.FACTORY_WORKFLOW_DEV_ORGANIZATION_ID;
  const secret = process.env.FACTORY_WORKFLOW_DEV_HANDOFF_SECRET;
  const userId = process.env.FACTORY_WORKFLOW_E2E_USER_ID;
  if (
    !deployment ||
    !organizationId ||
    !secret ||
    !userId ||
    !process.env.FACTORY_WORKFLOW_E2E_STORAGE_STATE
  ) {
    throw new Error(
      'Configure the disposable KFactory approval fixture in docs/kfactory-workflow-rollout.md'
    );
  }

  const binding = {
    deployment,
    organizationId,
    userId,
    workflowRevision: 1,
    factory: {
      workspaceId: randomUUID(),
      workflowId: randomUUID(),
      activationVersion: randomUUID(),
      repository: 'example-alpha/first',
    },
  };
  const approvalUrl = new URL('/kfactory-workflow-approval', web);
  approvalUrl.searchParams.set('request', binding.factory.activationVersion);
  const redactActivation = (value: string | undefined) =>
    value?.replaceAll(binding.factory.activationVersion, '[activation]');
  page.setDefaultTimeout(7_500);
  page.setDefaultNavigationTimeout(10_000);

  async function handoff(action: 'begin' | 'status' | 'revoke') {
    const response = await fetch(new URL('/api/internal/kfactory/workflow-approval', web), {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...binding, action }),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200 && !(action === 'revoke' && response.status === 202)) {
      throw new Error(`Local handoff ${action} returned HTTP ${response.status}`);
    }
    return handoffResult.parse(await response.json());
  }

  let observerUrl: string | undefined;
  await context.route('**/*', route =>
    new URL(route.request().url()).origin === web.origin || route.request().url() === observerUrl
      ? route.continue()
      : route.abort()
  );

  async function submit(label: string) {
    const [response] = await Promise.all([
      page.waitForResponse(
        response =>
          new URL(response.url()).pathname === browserPostPath &&
          response.request().method() === 'POST'
      ),
      page.getByRole('button', { name: label, exact: true }).click(),
    ]);
    const origin = await response.request().headerValue('origin');
    if (response.status() === 403) {
      await page.screenshot({ path: testInfo.outputPath('submission-forbidden.png') });
    }
    expect({
      status: response.status(),
      origin: origin === web.origin ? 'same-origin' : origin === 'null' ? 'opaque' : 'unexpected',
    }).toEqual({ status: 303, origin: 'same-origin' });
    expect(
      response.headers().location === approvalUrl.href,
      'redirect returns to the same activation'
    ).toBe(true);
  }

  let approvalAttempted = false;
  let approvalAccepted = false;
  try {
    const started = await handoff('begin');
    expect(started.status).toBe('pending');
    expect(
      started.approvalUrl === approvalUrl.href,
      'handoff returns the same activation URL'
    ).toBe(true);
    const approvalPage = await page.goto(approvalUrl.href);
    expect(approvalPage?.headers()['referrer-policy']).toBe('same-origin');
    const activation = page.locator('dt:text-is("Activation") + dd');
    await expect(activation).toBeVisible();
    expect(
      (await activation.textContent()) === binding.factory.activationVersion,
      'displayed activation matches'
    ).toBe(true);
    await expect(page.getByText(binding.factory.repository, { exact: true })).toBeVisible();
    approvalAttempted = true;
    await submit('Approve workflow and spending');
    await expect(page.getByRole('heading', { name: 'Approval recorded' })).toBeVisible();
    approvalAccepted = true;
    const approved = await handoff('status');
    expect(approved.status).toBe('approved');
    expect(approved.grantId).toBeDefined();
    expect(
      isDeepStrictEqual(approved.factory, binding.factory),
      'approved KFactory binding matches'
    ).toBe(true);
    expect(
      approved.organizationId === binding.organizationId,
      'approved organization matches'
    ).toBe(true);
    expect(approved.workflowRevision).toBe(binding.workflowRevision);
    await page.locator('main').screenshot({ path: testInfo.outputPath('approval-recorded.png') });

    let receivedReferrer: boolean | undefined;
    const observer = createServer((request, response) => {
      receivedReferrer = request.headers.referer !== undefined;
      response.end('Local referrer check');
    });
    try {
      observer.listen(0, '127.0.0.1');
      await once(observer, 'listening');
      const address = observer.address();
      if (!address || typeof address === 'string') throw new Error('No local observer address');
      observerUrl = `http://127.0.0.1:${address.port}/`;
      await page.evaluate(href => {
        const link = document.createElement('a');
        link.href = href;
        link.textContent = 'Local referrer check';
        document.body.append(link);
      }, observerUrl);
      await page.getByRole('link', { name: 'Local referrer check' }).click();
      await expect(page.getByText('Local referrer check', { exact: true })).toBeVisible();
      await expect(page).toHaveURL(observerUrl);
      expect(receivedReferrer).toBe(false);
    } finally {
      if (observer.listening) await observer[Symbol.asyncDispose]();
    }

    await page.goto(approvalUrl.href);
    await submit('Withdraw approval');
    await expect(page.getByRole('heading', { name: 'Approval withdrawn' })).toBeVisible();
    expect((await handoff('status')).status).toBe('revoked');
    await page.locator('main').screenshot({ path: testInfo.outputPath('approval-withdrawn.png') });
  } catch (error) {
    if (approvalAttempted) {
      testInfo.setTimeout(testInfo.timeout + 25_000);
      const status = (await handoff('status').catch(() => undefined))?.status;
      if (
        status === 'approved' ||
        status === 'issuing' ||
        status === 'revoking' ||
        (approvalAccepted && (status === undefined || status === 'unconfirmed'))
      ) {
        await handoff('revoke').catch(() => undefined);
      }
    }
    if (error instanceof Error) {
      error.message = redactActivation(error.message) ?? '';
      error.stack = redactActivation(error.stack);
    }
    throw error;
  }
});
