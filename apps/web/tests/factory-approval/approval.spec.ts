import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import { FactoryWorkflowBindingSchema } from '@kilocode/uts-contracts';
import * as z from 'zod';

const browserPostPath = '/api/auth/factory/workflow-approval';
const handoffResult = z.object({
  status: z.string(),
  approvalUrl: z.string().optional(),
  grantId: z.uuid().optional(),
  organizationId: z.string().optional(),
  workflowRevision: z.number().optional(),
  factory: FactoryWorkflowBindingSchema.optional(),
});

test('approves and withdraws the same Factory activation through native browser forms', async ({
  page,
  context,
  baseURL,
}, testInfo) => {
  const web = new URL(baseURL ?? '');
  if (web.protocol !== 'http:' || web.hostname !== 'localhost' || web.href !== `${web.origin}/`) {
    throw new Error(
      'Factory approval browser coverage requires an isolated http://localhost origin'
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
      'Configure the disposable Factory approval fixture in docs/factory-workflow-rollout.md'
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
  const approvalUrl = new URL('/factory-workflow-approval', web);
  approvalUrl.searchParams.set('request', binding.factory.activationVersion);

  async function handoff(action: 'begin' | 'status') {
    const response = await fetch(new URL('/api/internal/factory/workflow-approval', web), {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...binding, action }),
    });
    expect(response.status, `local handoff ${action}`).toBe(200);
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
    expect(response.headers().location === approvalUrl.href).toBe(true);
  }

  try {
    const started = await handoff('begin');
    expect(started.status).toBe('pending');
    expect(started.approvalUrl === approvalUrl.href).toBe(true);
    await page.goto(approvalUrl.href);
    await expect(page.getByText(binding.factory.activationVersion, { exact: true })).toBeVisible();
    await expect(page.getByText(binding.factory.repository, { exact: true })).toBeVisible();
    await submit('Approve workflow and spending');
    await expect(page.getByRole('heading', { name: 'Approval recorded' })).toBeVisible();
    const approved = await handoff('status');
    expect(approved.status).toBe('approved');
    expect(approved.grantId !== undefined).toBe(true);
    expect(approved.factory).toEqual(binding.factory);
    expect(approved.organizationId).toBe(binding.organizationId);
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
      observer.close();
    }

    await page.goto(approvalUrl.href);
    await submit('Withdraw approval');
    await expect(page.getByRole('heading', { name: 'Approval withdrawn' })).toBeVisible();
    expect(await handoff('status')).toEqual({ status: 'revoked' });
    await page.locator('main').screenshot({ path: testInfo.outputPath('approval-withdrawn.png') });
  } catch (error) {
    if (error instanceof Error) {
      const activation = binding.factory.activationVersion;
      error.message = error.message.replaceAll(activation, '[activation]');
      error.stack = error.stack?.replaceAll(activation, '[activation]');
    }
    throw error;
  }
});
