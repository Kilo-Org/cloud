import { randomUUID } from 'node:crypto';
import { quickFixWorkflow } from '../../workflows.fixture';
import type { TaskRead, TaskSummary } from '../api-types';
import { createSmokeClient, smokeIdempotencyKey, type SmokeClient } from '../client';
import { assertSmoke, assertSmokeEqual } from '../runner';
import type { SmokeScope } from '../types';
import type { LocalFlowContext, LocalSentinel } from './local-context';
import { localHttp, type LocalHttpResponse } from './local-identities';

export function localKey(name: string): string {
  return smokeIdempotencyKey(`local-${name}-${randomUUID().slice(0, 8)}`);
}

export function smokeClientFor(
  ctx: LocalFlowContext,
  token: string,
  scope: SmokeScope,
  _actorKey: string
): SmokeClient {
  return createSmokeClient({
    baseUrl: ctx.env.state.urls.baseUrl,
    token,
    actorKey: 'a',
    scope,
    maxRetries: 0,
  });
}

export function orgScope(ctx: LocalFlowContext, which: 'x' | 'y'): SmokeScope {
  return {
    kind: 'organization',
    organizationId: ctx.identities.identities.organizations[which].id,
  };
}

export function expectEmptyDeniedLocal(response: LocalHttpResponse, label: string): void {
  assertSmokeEqual(response.status, 404, `${label}: expected 404`);
  assertSmokeEqual(response.text, '', `${label}: expected empty body`);
  const cacheControl = response.headers.get('cache-control') ?? '';
  assertSmoke(
    cacheControl.includes('private') && cacheControl.includes('no-store'),
    `${label}: expected private no-store denial`
  );
}

export function expectAuthFailure(response: LocalHttpResponse, label: string): void {
  assertSmoke(
    response.status === 401 || response.status === 403,
    `${label}: expected shared authentication failure, got ${response.status}`
  );
  const contentType = response.headers.get('content-type') ?? '';
  assertSmoke(contentType.includes('application/json'), `${label}: expected JSON auth error`);
  assertSmoke(
    response.text.length > 0 && response.json !== null,
    `${label}: expected non-empty JSON auth error body`
  );
}

export async function createSentinelConfiguration(
  client: SmokeClient,
  prompt: string
): Promise<{ id: string; currentRevisionId: string; replayKey: string; replayBody: unknown }> {
  const replayKey = localKey('sentinel-config');
  const replayBody = { workflow: quickFixWorkflow };
  const created = await client.request<{ id: string; currentRevisionId: string; version: number }>(
    '/api/kfactory/configurations',
    { method: 'POST', idempotencyKey: replayKey, body: replayBody, expectedStatus: 201 }
  );
  const patched = await client.request<{ id: string; currentRevisionId: string; version: number }>(
    `/api/kfactory/configurations/${created.body.id}`,
    {
      method: 'PATCH',
      idempotencyKey: localKey('sentinel-prompt'),
      body: { expectedVersion: 1, prompt },
      expectedStatus: 200,
    }
  );
  const revision = await client.request<{ prompt: string }>(
    `/api/kfactory/configurations/${created.body.id}/revisions/${patched.body.currentRevisionId}`
  );
  assertSmokeEqual(revision.body.prompt, prompt, 'sentinel configuration prompt mismatch');
  return {
    id: created.body.id,
    currentRevisionId: patched.body.currentRevisionId,
    replayKey,
    replayBody,
  };
}

export async function createSentinelWorkspace(
  ctx: LocalFlowContext,
  workspace: 'personal' | 'x' | 'y',
  token: string,
  prompt: string,
  taskPrompt: string,
  documentContent: string
): Promise<LocalSentinel> {
  const scope =
    workspace === 'personal' ? ({ kind: 'personal' } as const) : orgScope(ctx, workspace);
  const client = smokeClientFor(ctx, token, scope, `local-sentinel-${workspace}`);
  const config = await createSentinelConfiguration(client, prompt);
  const task = await client.request<TaskSummary>('/api/kfactory/tasks', {
    method: 'POST',
    idempotencyKey: localKey(`sentinel-task-${workspace}`),
    body: {
      configurationId: config.id,
      configurationRevisionId: config.currentRevisionId,
      prompt: taskPrompt,
      units: [{ id: 'work', description: `${prompt} task unit` }],
    },
    expectedStatus: 201,
  });
  const taskRead = await client.request<TaskRead>(`/api/kfactory/tasks/${task.body.id}`);
  assertSmokeEqual(taskRead.body.prompt, taskPrompt, 'sentinel task prompt mismatch');
  const doc = await client.request<{
    id: string;
    currentRevision: { id: string };
  }>(`/api/kfactory/tasks/${task.body.id}/documents`, {
    method: 'POST',
    idempotencyKey: localKey(`sentinel-doc-${workspace}`),
    body: {
      name: `sentinels/${workspace}.md`,
      mediaType: 'text/markdown',
      content: documentContent,
    },
    expectedStatus: 201,
  });
  const download = await ctx.identities.kfactoryRequest(token, {
    path: `/api/kfactory/tasks/${task.body.id}/documents/${doc.body.id}/revisions/${doc.body.currentRevision.id}/download`,
    organizationId: scope.kind === 'organization' ? scope.organizationId : null,
  });
  assertSmokeEqual(download.status, 200, 'sentinel document download failed');
  assertSmokeEqual(download.text, documentContent, 'sentinel document readback mismatch');
  return {
    workspace,
    configurationId: config.id,
    configurationRevisionId: config.currentRevisionId,
    configurationReplayKey: config.replayKey,
    configurationReplayBody: config.replayBody,
    taskId: task.body.id,
    taskPrompt,
    documentId: doc.body.id,
    documentRevisionId: doc.body.currentRevision.id,
    documentContent,
  };
}

export async function cronRequest(
  ctx: LocalFlowContext,
  cronPath: string
): Promise<LocalHttpResponse> {
  return localHttp(ctx.env.state.urls.baseUrl, cronPath, {
    headers: { authorization: `Bearer ${ctx.env.state.secrets.cron}` },
    timeoutMs: 90_000,
  });
}

export async function listCounts(
  ctx: LocalFlowContext,
  token: string,
  scope: SmokeScope
): Promise<{ configurations: number; tasks: number }> {
  const client = smokeClientFor(ctx, token, scope, 'local-count');
  const configurations = await client.request<{ configurations: unknown[] }>(
    '/api/kfactory/configurations'
  );
  const tasks = await client.request<{ tasks: unknown[] }>('/api/kfactory/tasks');
  return {
    configurations: configurations.body.configurations.length,
    tasks: tasks.body.tasks.length,
  };
}

export async function recordCaseCheckpoint(
  ctx: LocalFlowContext,
  caseId: string,
  checkpointName: string,
  detail?: string,
  clearBefore = false
): Promise<void> {
  const result = ctx.runner.cases.find(item => item.id === caseId);
  if (clearBefore) ctx.clearScreen?.();
  if (result) {
    process.stdout.write(
      `[case] ${result.id} ${result.outcome.toUpperCase()}: ${result.actual ?? result.title}\n`
    );
    if (clearBefore) {
      process.stdout.write(`title: ${result.title}\n`);
      process.stdout.write(`expected: ${result.expected}\n`);
    }
  }
  if (detail) process.stdout.write(`${detail}\n`);
  await ctx.checkpoint?.(checkpointName, detail);
}
