import { createMessageId } from '../session/message-id.js';
import {
  SANDBOX_IDLE_TIMEOUT_DEFAULT_SECONDS,
  SANDBOX_IDLE_TIMEOUT_MAX_SECONDS,
  SANDBOX_IDLE_TIMEOUT_MIN_SECONDS,
} from '../shared/sandbox-idle-timeout.js';
import type { Hono } from 'hono';
import { isUnconfirmedMessageSend } from '@kilocode/app-shared/cloud-agent-error';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { getPgDb } from '../db/pg.js';
import { deleteSandboxV1Chat } from '../router/handlers/hosted-workspace-mutations.js';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { logControlDiagnostic, sanitizeDiagnosticToken } from '../sandbox-control/diagnostics.js';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';
import { requestContext } from '../request-context.js';
import { authenticateV1, type V1Auth } from './auth.js';
import { assertFactoryRepository, assertFactoryRequestLive } from './factory-workflow.js';
import { answerFactoryInteraction, sendFactoryMessage, stopFactoryChat } from './factory-chat.js';
import { readChangeFile, readChangesCapture } from './changes.js';
import { sizesForProvider } from '../sandbox-v1-catalog.js';
import {
  assertBillableBalance,
  assertSandboxV1Enabled,
  assertWorkspaceEntitled,
  assertWorkspaceInputOwnership,
  entitledProviders,
  loadWorkspaceForOwner,
  resolvePlacement,
  sandboxV1Enabled,
  uncachedRead,
} from './admission.js';
import { createPreview } from './previews.js';
import { streamExec } from './exec-stream.js';
import {
  claimIdempotency,
  readIdempotencyKey,
  replayResponse,
  requestHash,
} from './idempotency.js';
import {
  V1Failure,
  conflict,
  forbidden,
  invalid,
  notFound,
  parseBody,
  parseQuery,
  readJsonBody,
  unavailable,
} from './errors.js';
import {
  auditQuerySchema,
  changesCaptureSchema,
  changesFileQuerySchema,
  createChatSchema,
  createSandboxSchema,
  chatListQuerySchema,
  execResultSchema,
  execSchema,
  fileListQuerySchema,
  fileQuerySchema,
  fileReadQuerySchema,
  interactionsResponse,
  meSchema,
  rejectInteractionResponseSchema,
  replyInteractionResponseSchema,
  optionsSchema,
  sandboxListQuerySchema,
  sandboxListResponseSchema,
  sandboxPreflightSchema,
  workspaceChatListResponseSchema,
  patchSandboxSchema,
  previewSchema,
  processCreateSchema,
  processOutputQuerySchema,
  sendMessageSchema,
  signalSchema,
  replyInteractionSchema,
  rejectInteractionSchema,
} from './schemas.js';
import {
  createSandbox,
  deleteSandbox,
  listSandboxes,
  loadChat,
  listWorkspaceChats,
  patchSandbox,
  publicSandboxId,
  requireRunning,
  requireSandbox,
  type SandboxHandle,
  sandboxInfo,
  startSandbox,
  stopSandbox,
} from './workspaces.js';
import {
  createChat,
  getChat,
  getInteractions,
  getTurn,
  interruptChat,
  rejectInteraction,
  replyInteraction,
  requireChat,
  sendMessage,
  stopChat,
} from './chats.js';
import type { V1RouteId } from './scopes.js';
import { V1_ENTITLEMENT_EXEMPT_ROUTES, V1_ROUTES } from './scopes.js';
import { v1OpenApiJson } from './openapi.js';
import { json, type V1Handler } from './http.js';
import { chatFeedHandlers } from './chat-feed-routes.js';
import { terminalHandlers } from './terminals.js';
import { controlError, requireReady } from './sandbox-ready.js';
import { environmentHandlers } from './environments.js';
import { environmentBuildHandlers } from './environment-builds.js';
import { profileHandlers } from './profiles.js';
import { ISOLATED_REPOSITORY_MODEL } from '../kilo/isolated-repository-gateway.js';
import {
  assertIsolatedRepositoryControls,
  isolatedRepositoryRequest,
} from './isolated-repository.js';

const SANDBOX_BODY_BYTES = 64 * 1024;
const EXEC_BODY_BYTES = 128 * 1024;
const FILE_BYTES = 10 * 1024 * 1024;

function accepted(
  input: { operationId: string; retryAfterSeconds: number; generation?: string; status?: string },
  location: string
): Response {
  return json(
    {
      operationId: input.operationId,
      ...(input.generation === undefined ? {} : { generation: input.generation }),
      status: input.status ?? 'accepted',
    },
    202,
    {
      location,
      'retry-after': String(input.retryAfterSeconds),
    }
  );
}

function idempotentHeaders(key: string | null): Record<string, string> {
  return key === null ? {} : { 'idempotency-key': key };
}

function mutationKey(request: Request, auth: V1Auth & { credential: 'workflow' }): string;
function mutationKey(request: Request, auth: V1Auth): string | null;
function mutationKey(request: Request, auth: V1Auth): string | null {
  const key = readIdempotencyKey(request);
  if (auth.factory && key === null) {
    throw invalid('invalid_idempotency_key', 'Workflow requests require an Idempotency-Key');
  }
  return key;
}

function assertWorkspaceModel(handle: SandboxHandle | undefined, model: string): void {
  if (
    handle?.runtime?.workspace?.spec.repositoryPolicy === 'isolated-read-only' &&
    model !== ISOLATED_REPOSITORY_MODEL
  ) {
    throw invalid(
      'unsupported_model',
      `Isolated repository sandboxes require ${ISOLATED_REPOSITORY_MODEL}`
    );
  }
}

async function validateFactoryEmptyBody(request: Request): Promise<void> {
  const body = await readJsonBody(request, SANDBOX_BODY_BYTES);
  if (body !== undefined) parseBody(rejectInteractionSchema, body);
}

function factoryOperationId(hash: string): string {
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function openApiDocument(): Response {
  return new Response(v1OpenApiJson(), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'public, max-age=300',
    },
  });
}

/** Registers every `/v1` route. The route table and the scope map are the same list. */
export function registerV1Routes(app: Hono<HonoContext>): void {
  const handlers: Readonly<Record<Exclude<V1RouteId, 'GET /v1/openapi.json'>, V1Handler>> = {
    ...chatFeedHandlers,
    ...terminalHandlers,
    ...environmentHandlers,
    ...environmentBuildHandlers,
    ...profileHandlers,

    'GET /v1/me': async (c, auth) => {
      return json(
        meSchema.parse({
          userId: auth.principal.userId,
          organizationId: auth.principal.orgId,
          scope: auth.scope,
          sandboxApiEnabled: sandboxV1Enabled(c.env, auth.principal),
        })
      );
    },

    'GET /v1/sandboxes/options': async (c, auth) => {
      const providers = await entitledProviders(c.env, auth.principal);
      return json(
        optionsSchema.parse({
          providers: providers.map(provider => ({
            provider: provider.provider,
            persistence: provider.persistence,
            sizes: sizesForProvider(provider.provider),
          })),
          defaultProvider: providers[0]?.provider ?? null,
          idleTimeoutSeconds: {
            min: SANDBOX_IDLE_TIMEOUT_MIN_SECONDS,
            max: SANDBOX_IDLE_TIMEOUT_MAX_SECONDS,
            default: SANDBOX_IDLE_TIMEOUT_DEFAULT_SECONDS,
          },
        })
      );
    },

    'POST /v1/sandboxes/preflight': async (c, auth) => {
      const body = parseBody(
        createSandboxSchema,
        await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES)
      );
      if (auth.factory) assertFactoryRepository(auth.factory, body);
      const target = isolatedRepositoryRequest(body, auth.principal.orgId);
      await assertIsolatedRepositoryControls(c.env, { ...target, userId: auth.principal.userId });
      await resolvePlacement(c.env, auth.principal, {
        provider: 'kilo-managed',
        ...(body.size === undefined ? {} : { size: body.size }),
      });
      return json(
        sandboxPreflightSchema.parse({
          ...target,
          provider: 'kilo-managed',
          repositoryPolicy: 'isolated-read-only',
          model: ISOLATED_REPOSITORY_MODEL,
        })
      );
    },

    'POST /v1/sandboxes': async (c, auth) => {
      const body = parseBody(
        createSandboxSchema,
        await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES)
      );
      if (auth.factory) assertFactoryRepository(auth.factory, body);
      const repositoryAuthority =
        body.repositoryPolicy === undefined
          ? undefined
          : await assertIsolatedRepositoryControls(c.env, {
              ...isolatedRepositoryRequest(body, auth.principal.orgId),
              userId: auth.principal.userId,
            });
      await assertWorkspaceInputOwnership(c.env, auth.principal, body);
      const repositories = body.repositories ?? [];
      if (body.environmentId === undefined && repositories.length > 1) {
        throw invalid('unsupported_repositories', 'One repository per sandbox is supported');
      }
      const key = mutationKey(c.req.raw, auth);
      const claim =
        key === null
          ? null
          : await claimIdempotency(c.env, {
              userId: auth.principal.userId,
              orgId: auth.principal.orgId,
              operation: 'sandboxes.create',
              parentId: auth.factory?.grantId,
              key,
              intent: body,
              // The stored answer may be an R2 artifact. Check the sandbox still
              // exists for this caller before the artifact is read, so a delete
              // replays the route's 404 rather than an unavailable artifact.
              beforeReplay: async resourceId => {
                if (auth.factory) {
                  if (resourceId === null) throw notFound('No such sandbox');
                  await requireSandbox(c.env, auth, resourceId).catch((error: unknown) => {
                    if (error instanceof V1Failure && error.code === 'workspace_deleting') {
                      throw notFound('No such sandbox');
                    }
                    throw error;
                  });
                  return;
                }
                if (resourceId === null) return;
                const row = await loadWorkspaceForOwner(
                  c.env,
                  auth.principal,
                  `worktree_${resourceId}`
                );
                if (row === null || row.deletionStartedAt !== null)
                  throw notFound('No such sandbox');
              },
            });
      if (claim !== null && claim.kind === 'replay') return replayResponse(claim);
      try {
        const info = await createSandbox(c.env, auth, {
          ...(repositoryAuthority === undefined
            ? {}
            : { repositoryPolicy: body.repositoryPolicy, repositoryAuthority }),
          ...(body.provider === undefined ? {} : { provider: body.provider }),
          ...(body.size === undefined ? {} : { size: body.size }),
          sandboxId: claim?.resourceId,
          ...(body.environmentId === undefined ? {} : { environmentId: body.environmentId }),
          ...(body.profileId === undefined ? {} : { profileId: body.profileId }),
          ...(repositories.length === 0 ? {} : { repositories }),
          ...(body.idleTimeoutSeconds === undefined
            ? {}
            : { idleTimeoutSeconds: body.idleTimeoutSeconds }),
          ...(body.label === undefined ? {} : { label: body.label }),
        });
        await claim?.complete({ status: 201, body: info, resourceId: info.id });
        return json(info, 201, {
          location: `/v1/sandboxes/${info.id}`,
          ...idempotentHeaders(key),
        });
      } catch (error) {
        await claim?.fail();
        throw error;
      }
    },

    'GET /v1/sandboxes': async (c, auth) => {
      const query = parseQuery(sandboxListQuerySchema, new URL(c.req.url));
      const page = await listSandboxes(c.env, auth, { ...query, limit: query.limit ?? 25 });
      return json(sandboxListResponseSchema.parse(page));
    },

    'GET /v1/sandboxes/:id': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const handle = await requireSandbox(c.env, auth, id);
      return json(sandboxInfo(handle.row, handle.runtime));
    },

    'PATCH /v1/sandboxes/:id': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const body = parseBody(patchSandboxSchema, await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES));
      if (body.egressMode !== undefined || body.egressAllowlist !== undefined) {
        logControlDiagnostic(
          'cloud_agent_sandbox_v1_patch_refused',
          { reason: 'immutable_field' },
          'warn'
        );
        throw invalid('immutable_placement', 'Egress is fixed when the sandbox is created');
      }
      if (body.label === undefined) throw invalid('unsupported_field', 'Specify a label');
      const handle = await requireSandbox(c.env, auth, id);
      return json(await patchSandbox(c.env, auth, handle, body.label));
    },

    'DELETE /v1/sandboxes/:id': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const handle = await requireSandbox(c.env, auth, id, 'cleanup');
      const key = auth.factory ? mutationKey(c.req.raw, auth) : null;
      if (auth.factory) {
        await validateFactoryEmptyBody(c.req.raw);
        await assertFactoryRequestLive(auth);
      }
      await deleteSandbox(c.env, auth, handle);
      return accepted(
        {
          operationId: auth.factory
            ? factoryOperationId(
                await requestHash([auth.factory.grantId, handle.row.worktreeId, 'delete', key])
              )
            : crypto.randomUUID(),
          retryAfterSeconds: 2,
          status: 'deleting',
        },
        `/v1/sandboxes/${publicSandboxId(handle.row.worktreeId)}`
      );
    },

    'POST /v1/sandboxes/:id/start': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const handle = await requireSandbox(c.env, auth, id);
      const result = await startSandbox(c.env, auth, handle);
      return accepted(
        {
          operationId: crypto.randomUUID(),
          retryAfterSeconds: 2,
          generation: result.generation,
          status: result.status,
        },
        `/v1/sandboxes/${id}`
      );
    },

    'POST /v1/sandboxes/:id/stop': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const handle = await requireSandbox(c.env, auth, id, 'cleanup');
      if (handle.summaryUnavailable) {
        throw unavailable(
          'sandbox_summary_unavailable',
          'The sandbox state is unavailable; retry the stop'
        );
      }
      const isolated = handle.runtime?.workspace?.spec.repositoryPolicy === 'isolated-read-only';
      if (auth.credential === 'workflow' || isolated) {
        const key = mutationKey(c.req.raw, auth);
        if (!key)
          throw invalid(
            'idempotency_key_required',
            'An Idempotency-Key is required to stop an isolated repository allocation'
          );
        await validateFactoryEmptyBody(c.req.raw);
        await assertFactoryRequestLive(auth);
        const keyHash = await requestHash([
          auth.factory?.grantId ?? auth.principal.userId,
          handle.row.worktreeId,
          'stop',
          key,
        ]);
        const operationId = factoryOperationId(keyHash);
        const result = await (
          auth.factory
            ? handle.control.stopFactoryWorkspace({ grantId: auth.factory.grantId, keyHash })
            : handle.control.stopIsolatedRepositoryWorkspace(keyHash)
        ).catch(() => {
          throw unavailable('stop_unconfirmed', 'Retry the sandbox stop with the same key', 1);
        });
        if (result === 'not_owned') throw notFound('No such sandbox');
        if (result === 'confirmed') return json({ operationId, status: 'stopped' });
        return accepted(
          { operationId, retryAfterSeconds: 2, status: 'stopping' },
          `/v1/sandboxes/${publicSandboxId(handle.row.worktreeId)}`
        );
      }
      const result = await stopSandbox(handle);
      return accepted(
        {
          operationId: crypto.randomUUID(),
          retryAfterSeconds: 2,
          status: result.status,
        },
        `/v1/sandboxes/${id}`
      );
    },

    'GET /v1/sandboxes/:id/changes': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const handle = await requireSandbox(c.env, auth, id);
      const workspace = handle.runtime?.workspace ?? null;
      await assertWorkspaceEntitled(c.env, auth.principal, workspace);
      return json(
        changesCaptureSchema.parse(
          await readChangesCapture(
            c.env,
            auth,
            handle.control,
            handle.row.worktreeId,
            workspace,
            c.req.raw.signal
          )
        )
      );
    },

    'GET /v1/sandboxes/:id/changes/file': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const url = new URL(c.req.url);
      const query = parseQuery(changesFileQuerySchema, url);
      const handle = await requireSandbox(c.env, auth, id);
      const workspace = handle.runtime?.workspace ?? null;
      await assertWorkspaceEntitled(c.env, auth.principal, workspace);
      return await readChangeFile(
        c.env,
        auth,
        handle.control,
        handle.row.worktreeId,
        workspace,
        query,
        c.req.header('if-none-match'),
        c.req.raw.signal
      );
    },

    'GET /v1/sandboxes/:id/audit': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const url = new URL(c.req.url);
      parseQuery(auditQuerySchema, url);
      await requireSandbox(c.env, auth, id);
      // This API records every refusal and lifecycle change in Axiom; the durable audit store lands
      // with the config and build surface. The endpoint is passive and answers an empty page.
      return json({ items: [], nextCursor: null });
    },

    'POST /v1/sandboxes/:id/previews': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const body = parseBody(previewSchema, await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES));
      const handle = await requireSandbox(c.env, auth, id);
      if (handle.runtime?.workspace?.spec.repositoryPolicy === 'isolated-read-only') {
        throw forbidden(
          'preview_not_supported',
          'Isolated repository sandboxes do not support previews'
        );
      }
      return json(await createPreview(c.env, auth, handle, body, c.req.raw.signal), 201);
    },

    'POST /v1/sandboxes/:id/processes': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const body = parseBody(processCreateSchema, await readJsonBody(c.req.raw, EXEC_BODY_BYTES));
      const handle = await requireSandbox(c.env, auth, id);
      const key = readIdempotencyKey(c.req.raw);
      const claim =
        key === null
          ? null
          : await claimIdempotency(c.env, {
              userId: auth.principal.userId,
              orgId: auth.principal.orgId,
              operation: 'processes.create',
              parentId: handle.row.worktreeId,
              key,
              intent: body,
            });
      if (claim?.kind === 'replay') return replayResponse(claim);
      try {
        const ready = await requireReady(c.env, auth, handle, c.req.raw);
        const started = await ready.control.startWorkspaceProcess({
          ...processInput(body, claim?.resourceId),
          ...(claim === null
            ? {}
            : { idempotencyKey: claim.resourceId, requestSha256: await requestHash(body) }),
          ...(body.detached === true ? { detached: true as const } : {}),
        });
        if (!started.ok) throw controlError(started.error);
        const result = {
          pid: started.processId,
          status: started.replayed ? 'running' : 'starting',
          replayed: started.replayed,
        };
        await claim?.complete({ status: 201, body: result, resourceId: started.processId });
        return json(result, 201, {
          location: `/v1/sandboxes/${id}/processes/${started.processId}`,
        });
      } catch (error) {
        await claim?.fail();
        throw error;
      }
    },

    'GET /v1/sandboxes/:id/processes': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const handle = await requireSandbox(c.env, auth, id);
      await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
      const processes = await listWorkspaceProcessSummaries(handle.control);
      return json({ items: processes.map(processInfo) });
    },

    'GET /v1/sandboxes/:id/processes/:pid': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const pid = c.req.param('pid') ?? '';
      const handle = await requireSandbox(c.env, auth, id);
      await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
      const process = await handle.control.getWorkspaceProcess(pid);
      if (process === null) throw notFound('No such process');
      return json(processInfo(process));
    },

    'GET /v1/sandboxes/:id/processes/:pid/output': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const pid = c.req.param('pid') ?? '';
      const { from } = parseQuery(processOutputQuerySchema, new URL(c.req.url));
      const handle = await requireSandbox(c.env, auth, id);
      await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
      const output = await handle.control.readWorkspaceProcessOutput({
        processId: pid,
        fromSeq: from,
      });
      if (!output.ok) throw controlError(output.error);
      return json({ chunks: output.chunks.map(chunk => ({ ...chunk, encoding: 'base64' })) });
    },

    'POST /v1/sandboxes/:id/processes/:pid/signal': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const pid = c.req.param('pid') ?? '';
      const body = parseBody(signalSchema, await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES));
      const handle = await requireSandbox(c.env, auth, id);
      await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
      const result = await handle.control.signalWorkspaceProcess({
        processId: pid,
        signal: body.signal,
      });
      if (result.ok) return json({ delivered: true });
      if (result.deferred !== undefined) {
        return accepted(
          { ...result.deferred, retryAfterSeconds: 1, status: 'deferred' },
          `/v1/sandboxes/${id}/processes/${pid}`
        );
      }
      throw controlError(result.error);
    },

    'POST /v1/sandboxes/:id/exec': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const body = parseBody(execSchema, await readJsonBody(c.req.raw, EXEC_BODY_BYTES));
      const stream = (c.req.header('accept') ?? '').includes('application/x-ndjson');
      const handle = await requireSandbox(c.env, auth, id);
      const key = readIdempotencyKey(c.req.raw);
      const claim =
        key === null
          ? null
          : await claimIdempotency(c.env, {
              userId: auth.principal.userId,
              orgId: auth.principal.orgId,
              operation: 'exec',
              parentId: handle.row.worktreeId,
              key,
              intent: { body, stream },
              ...(stream ? {} : { activeForMs: (body.timeoutSeconds ?? 300) * 1000 + 30_000 }),
            });
      if (claim?.kind === 'replay') {
        if (!stream) return replayResponse(claim);
        if (claim.resourceId === null) throw notFound('No such process');
        await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
        return streamExec(handle.control, auth, claim.resourceId, {
          'idempotent-replayed': 'true',
        });
      }
      try {
        const ready = await requireReady(c.env, auth, handle, c.req.raw);
        const input = {
          ...processInput(body, claim?.resourceId),
          ...(claim === null
            ? {}
            : {
                idempotencyKey: claim.resourceId,
                requestSha256: await requestHash({ body, stream }),
              }),
        };
        if (stream) {
          const started = await ready.control.startWorkspaceProcess({ ...input, detached: true });
          if (!started.ok) throw controlError(started.error);
          await claim?.complete({
            status: 200,
            body: { pid: started.processId },
            resourceId: started.processId,
          });
          return streamExec(ready.control, auth, started.processId);
        }
        const execution = await ready.control.execWorkspaceCommand(input);
        const error = execution.error;
        if (!execution.ok && error !== undefined && error.code !== 'terminal_result_missing')
          throw controlError(error);
        const result = execResultSchema.parse({
          pid: execution.processId,
          exitCode: execution.exitCode,
          signal: execution.signal,
          stdout: execution.stdout,
          stderr: execution.stderr,
          timedOut: execution.timedOut,
          truncated: execution.truncated,
          outputGaps: execution.outputGaps,
        });
        if (!execution.ok) {
          throw new V1Failure(
            503,
            'exec_result_missing',
            error?.message ?? 'The result is unavailable',
            {
              retryable: true,
              retryAfterSeconds: 1,
              details: result,
            }
          );
        }
        await claim?.complete({ status: 200, body: result, resourceId: execution.processId });
        return json(result);
      } catch (error) {
        await claim?.fail();
        throw error;
      }
    },

    'GET /v1/sandboxes/:id/files': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const query = parseQuery(fileReadQuerySchema, new URL(c.req.url));
      const handle = await requireSandbox(c.env, auth, id);
      await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
      requireRunning(handle);
      const file = await handle.control.readWorkspaceFile(query.path);
      if (!file.ok) throw controlError(file.error);
      return new Response(file.value, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(file.value.byteLength),
          'cache-control': 'no-store',
        },
      });
    },

    'PUT /v1/sandboxes/:id/files': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const query = parseQuery(fileQuerySchema, new URL(c.req.url));
      const handle = await requireSandbox(c.env, auth, id);
      const ready = await requireReady(c.env, auth, handle, c.req.raw);
      const declared = Number(c.req.header('content-length') ?? '0');
      if (Number.isFinite(declared) && declared > FILE_BYTES) {
        throw new V1Failure(413, 'payload_too_large', 'Files are at most 10 MiB');
      }
      const read =
        c.req.raw.body === null
          ? ({ ok: true, bytes: new Uint8Array() } as const)
          : await readBoundedStream(c.req.raw.body, FILE_BYTES);
      if (!read.ok) {
        throw new V1Failure(413, 'payload_too_large', 'Files are at most 10 MiB');
      }
      const content = read.bytes;
      const mode = query.mode === undefined ? undefined : Number.parseInt(query.mode, 8);
      const fileMode = query.fileMode === 'overwrite' ? undefined : query.fileMode;
      const written = await ready.control.writeWorkspaceFile(query.path, content, mode, fileMode);
      if (!written.ok) {
        if (fileMode === 'create' && written.error.code === 'conflict')
          throw new V1Failure(409, 'file_exists', 'The file already exists');
        throw controlError(written.error);
      }
      return json({ path: query.path, bytes: written.value.size });
    },

    'DELETE /v1/sandboxes/:id/files': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const query = parseQuery(fileReadQuerySchema, new URL(c.req.url));
      const handle = await requireSandbox(c.env, auth, id);
      const ready = await requireReady(c.env, auth, handle, c.req.raw);
      const removed = await ready.control.removeWorkspacePath(query.path);
      if (!removed.ok) throw controlError(removed.error);
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    },

    'GET /v1/sandboxes/:id/files/list': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const query = parseQuery(fileListQuerySchema, new URL(c.req.url));
      const handle = await requireSandbox(c.env, auth, id);
      await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
      requireRunning(handle);
      const result = await handle.control.listWorkspaceFiles(
        query.path ?? '/',
        query.cursor,
        query.limit
      );
      if (!result.ok) throw controlError(result.error);
      return json(result.value);
    },

    'POST /v1/sandboxes/:id/chats': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const body = parseBody(createChatSchema, await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES));
      if (body.model === undefined) throw invalid('model_required', 'A model is required');
      const handle = await requireSandbox(c.env, auth, id);
      assertWorkspaceModel(handle, body.model);
      const key = mutationKey(c.req.raw, auth);
      const claim =
        key === null
          ? null
          : await claimIdempotency(c.env, {
              userId: auth.principal.userId,
              orgId: auth.principal.orgId,
              operation: 'chats.create',
              parentId: handle.row.worktreeId,
              key,
              intent: body,
              resourceId: createMessageId(),
            });
      if (claim?.kind === 'replay') {
        if (claim.resourceId === null) throw notFound('No such chat');
        await requireChat(c.env, auth, claim.resourceId);
        return replayResponse(claim);
      }
      try {
        await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
        await assertBillableBalance(c.env, auth.token, auth.principal.orgId);
        await assertFactoryRequestLive(auth);
        const created = await createChat(
          c.env,
          auth,
          handle,
          {
            prompt: body.prompt,
            messageId: claim?.resourceId,
            unattendedMode: body.unattendedMode,
            model: body.model,
            ...(body.agent === undefined ? {} : { agent: body.agent }),
            ...(body.effort === undefined ? {} : { effort: body.effort }),
          },
          requestContext(c)
        );
        await claim?.complete({ status: 201, body: created, resourceId: created.chat.id });
        return json(created, 201, {
          location: `/v1/chats/${created.chat.id}`,
          ...idempotentHeaders(key),
        });
      } catch (error) {
        await claim?.fail();
        throw error;
      }
    },

    'GET /v1/sandboxes/:id/chats': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const handle = await requireSandbox(c.env, auth, id);
      const rows = await listChatsForWorktree(c.env, auth, handle.row.worktreeId);
      return json(workspaceChatListResponseSchema.parse({ items: rows }));
    },

    'GET /v1/chats': async (c, auth) => {
      const query = parseQuery(chatListQuerySchema, new URL(c.req.url));
      const items = await listChats(c.env, auth, query.limit ?? 25);
      return json({ items });
    },

    'GET /v1/chats/:id': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const chat = await requireChat(c.env, auth, id);
      const view = await getChat(chat);
      await assertFactoryRequestLive(auth);
      return json(view);
    },

    'DELETE /v1/chats/:id': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const key = readIdempotencyKey(c.req.raw);
      const claim =
        key === null
          ? null
          : await claimIdempotency(c.env, {
              userId: auth.principal.userId,
              orgId: auth.principal.orgId,
              operation: 'chats.delete',
              parentId: id,
              key,
              intent: {},
            });
      if (claim?.kind === 'replay') return replayResponse(claim);
      try {
        const chat = await loadChat(c.env, auth, id);
        if (claim === null && !chat?.cloudAgentSessionId) throw notFound('No such chat');
        const operationKey = claim?.resourceId ?? crypto.randomUUID();
        const deleted = await deleteSandboxV1Chat({
          env: c.env,
          userId: auth.principal.userId,
          organizationId: auth.principal.orgId,
          requestedId: id,
          operationKey,
          chat: chat?.cloudAgentSessionId ? chat : null,
        });
        if (deleted.cleanup === 'pending') {
          await claim?.fail();
          return accepted(
            {
              operationId: operationKey,
              retryAfterSeconds: 2,
              status: 'deleting',
            },
            `/v1/chats/${deleted.sessionId}`
          );
        }
        const body = { deleted: true, cleanup: deleted.cleanup };
        await claim?.complete({ status: 200, body, resourceId: deleted.sessionId });
        return json(body);
      } catch (error) {
        await claim?.fail();
        throw error;
      }
    },

    'POST /v1/chats/:id/messages': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const body = parseBody(sendMessageSchema, await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES));
      if (body.model === undefined) throw invalid('model_required', 'A model is required');
      const chat = await requireChat(c.env, auth, id);
      if (auth.credential === 'workflow') {
        assertWorkspaceModel(chat.factorySandbox, body.model);
        return sendFactoryMessage(
          c.env,
          auth,
          chat,
          mutationKey(c.req.raw, auth),
          {
            ...body,
            model: body.model,
          },
          requestContext(c)
        );
      }
      const row = await requireSandbox(c.env, auth, chat.worktreeId);
      assertWorkspaceModel(row, body.model);
      const key = readIdempotencyKey(c.req.raw);
      const claim =
        key === null
          ? null
          : await claimIdempotency(c.env, {
              userId: auth.principal.userId,
              orgId: auth.principal.orgId,
              operation: 'chats.messages',
              parentId: chat.cloudAgentSessionId,
              key,
              intent: body,
              resourceId: createMessageId(),
            });
      if (claim?.kind === 'replay') {
        if (claim.resourceId === null || (await getTurn(chat, claim.resourceId)) === null)
          throw notFound('No such turn');
        return replayResponse(claim);
      }
      try {
        await assertWorkspaceEntitled(c.env, auth.principal, row.runtime?.workspace ?? null);
        await assertBillableBalance(c.env, auth.token, auth.principal.orgId);
        const sent = await sendMessage(
          c.env,
          auth,
          chat,
          {
            prompt: body.prompt,
            messageId: claim?.resourceId,
            unattendedMode: body.unattendedMode,
            model: body.model,
            ...(body.agent === undefined ? {} : { agent: body.agent }),
            ...(body.effort === undefined ? {} : { effort: body.effort }),
          },
          requestContext(c)
        );
        await claim?.complete({ status: 200, body: sent, resourceId: sent.messageId ?? undefined });
        return json(sent);
      } catch (error) {
        await claim?.fail();
        // A keyless send has no message identity a retry can reuse: repeating it
        // mints a new id and can run the same prompt twice. Answer a conflict so
        // the caller checks the chat instead of retrying.
        if (key === null && isUnconfirmedSendError(error)) {
          throw conflict(
            'message_delivery_unconfirmed',
            'The message may have been queued. Check the chat turns before sending again.'
          );
        }
        throw error;
      }
    },

    'GET /v1/chats/:id/turns/:messageId': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const messageId = c.req.param('messageId') ?? '';
      const chat = await requireChat(c.env, auth, id);
      const turn = await getTurn(chat, messageId);
      if (turn === null) throw notFound('No such turn');
      await assertFactoryRequestLive(auth);
      return json(turn);
    },

    'GET /v1/chats/:id/interactions': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const chat = await requireChat(c.env, auth, id);
      const items = await getInteractions(chat, auth.factory?.grantId);
      await assertFactoryRequestLive(auth);
      return json(interactionsResponse.parse({ items }));
    },

    'POST /v1/chats/:id/interactions/:iid/reply': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const iid = c.req.param('iid') ?? '';
      const body = parseBody(
        replyInteractionSchema,
        await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES)
      );
      const chat = await requireChat(c.env, auth, id);
      if (auth.credential === 'workflow') {
        const key = mutationKey(c.req.raw, auth);
        await assertWorkspaceEntitled(
          c.env,
          auth.principal,
          chat.factorySandbox?.runtime?.workspace ?? null
        );
        return answerFactoryInteraction(auth, chat, key, {
          action: 'answer',
          questionId: iid,
          answers: body.answers,
        });
      }
      const row = await requireSandbox(c.env, auth, chat.worktreeId);
      await assertWorkspaceEntitled(c.env, auth.principal, row.runtime?.workspace ?? null);
      // No balance check: a live answer queues nothing, and the shared answer admission checks
      // the balance before a reply that continues a settled turn.
      await replyInteraction(c.env, auth, chat, iid, body.answers, requestContext(c));
      return json(replyInteractionResponseSchema.parse({ replied: true }));
    },

    'POST /v1/chats/:id/interactions/:iid/reject': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const iid = c.req.param('iid') ?? '';
      parseBody(rejectInteractionSchema, await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES));
      const chat = await requireChat(c.env, auth, id);
      if (auth.credential === 'workflow') {
        return answerFactoryInteraction(auth, chat, mutationKey(c.req.raw, auth), {
          action: 'reject',
          questionId: iid,
        });
      }
      await rejectInteraction(c.env, auth, chat, iid, requestContext(c));
      return json(rejectInteractionResponseSchema.parse({ rejected: true }));
    },

    'POST /v1/chats/:id/interrupt': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const chat = await requireChat(c.env, auth, id);
      return json(await interruptChat(chat));
    },

    'POST /v1/chats/:id/stop': async (c, auth) => {
      const id = c.req.param('id') ?? '';
      const chat = await requireChat(c.env, auth, id);
      if (auth.credential === 'workflow') {
        const key = mutationKey(c.req.raw, auth);
        await validateFactoryEmptyBody(c.req.raw);
        await assertFactoryRequestLive(auth);
        return json(await stopFactoryChat(auth, chat, key));
      }
      return json(await stopChat(chat));
    },
  };

  for (const route of V1_ROUTES) {
    const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
    app[method](route.path, async c => {
      try {
        if (route.id === 'GET /v1/openapi.json') return openApiDocument();
        const auth = await authenticateV1(c.env, c.req.raw, route.id, requestContext(c));
        if (auth === null) throw new V1Failure(401, 'unauthorized', 'Authentication is required');
        if (!V1_ENTITLEMENT_EXEMPT_ROUTES.has(route.id)) {
          assertSandboxV1Enabled(c.env, auth.principal);
        }
        return await handlers[route.id](c, auth);
      } catch (error) {
        return handleFailure(route.id, error);
      }
    });
  }
}

/**
 * The status a tRPC refusal from a shared service maps to. 412 is not a `/v1` status, so a failed
 * precondition is a conflict, as the spec's status list says.
 */
const TRPC_STATUS: Partial<Record<TRPCError['code'], number>> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PRECONDITION_FAILED: 409,
  PAYLOAD_TOO_LARGE: 413,
  TOO_MANY_REQUESTS: 429,
  SERVICE_UNAVAILABLE: 503,
};

/** Logs every failure once under the route, then answers it with the public envelope. */
function handleFailure(routeId: V1RouteId, error: unknown): Response {
  const failure = publicFailure(error);
  logControlDiagnostic(
    'cloud_agent_sandbox_v1_failure',
    {
      route: sanitizeDiagnosticToken(routeId),
      reason: failure.code,
      status: failure.status,
      ...(error instanceof TRPCError ? { trpcCode: error.code } : {}),
      ...(error instanceof V1Failure || error instanceof TRPCError
        ? {}
        : { error: error instanceof Error ? error.name : typeof error }),
    },
    failure.status >= 500 ? 'error' : 'warn'
  );
  return failure.response();
}

/**
 * The Worker's unknown-outcome send refusal. A request without an
 * `Idempotency-Key` has no message identity to retry with.
 */
function isUnconfirmedSendError(error: unknown): boolean {
  return error instanceof TRPCError && isUnconfirmedMessageSend(error.code, error.message);
}

function publicFailure(error: unknown): V1Failure {
  if (error instanceof V1Failure) return error;
  const status = error instanceof TRPCError ? TRPC_STATUS[error.code] : undefined;
  if (error instanceof TRPCError && status !== undefined) {
    return new V1Failure(status, 'sandbox_operation_refused', error.message);
  }
  return new V1Failure(500, 'internal_error', 'An internal error occurred');
}

function isRpcMethodUnavailable(error: unknown, method: string): boolean {
  return (
    error instanceof Error &&
    error.message.includes('does not implement the method') &&
    error.message.includes(method)
  );
}

/**
 * Reads the bounded public process list, falling back to the older full-list RPC
 * when the receiver predates the summary projection.
 */
async function listWorkspaceProcessSummaries(
  control: SandboxHandle['control']
): Promise<Array<Parameters<typeof processInfo>[0]>> {
  if (typeof control.getWorkspaceProcessSummaries === 'function') {
    try {
      return await control.getWorkspaceProcessSummaries();
    } catch (error) {
      if (!isRpcMethodUnavailable(error, 'getWorkspaceProcessSummaries')) throw error;
    }
  }
  return control.getWorkspaceProcesses();
}

function processInfo(process: {
  pid: string;
  status: string;
  exitCode: number | null;
  signal: string | null;
  startedAt: number | null;
  endedAt: number | null;
}) {
  return {
    pid: process.pid,
    status:
      process.status === 'starting' || process.status === 'running'
        ? process.status
        : process.status === 'exited'
          ? ('exited' as const)
          : ('lost' as const),
    exitCode: process.exitCode,
    signal: process.signal,
    startedAt: process.startedAt,
    endedAt: process.endedAt,
  };
}

function processInput(
  body: {
    argv: string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin?: string;
    timeoutSeconds?: number;
  },
  processId: string = crypto.randomUUID()
) {
  return {
    processId,
    argv: body.argv,
    ...(body.cwd === undefined ? {} : { cwd: body.cwd }),
    ...(body.env === undefined ? {} : { env: body.env }),
    ...(body.stdin === undefined ? {} : { stdin: body.stdin }),
    timeoutMs: (body.timeoutSeconds ?? 300) * 1000,
  };
}

/** Streams the output of the admitted process, including frames published before a replay. */
async function listChatsForWorktree(
  env: Env,
  auth: V1Auth,
  worktreeId: string
): Promise<Array<{ id: string; kiloSessionId: string; status: string }>> {
  const rows = await listWorkspaceChats(env, auth, worktreeId);
  return rows
    .filter(row => row.cloudAgentSessionId !== '')
    .map(row => ({
      id: row.cloudAgentSessionId,
      kiloSessionId: row.sessionId,
      status: 'idle',
    }));
}

async function listChats(
  env: Env,
  auth: V1Auth,
  limit: number
): Promise<Array<{ id: string; kiloSessionId: string; status: string }>> {
  const db = getPgDb(env);
  const rows = await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      ...uncachedRead,
    })
    .from(cli_sessions_v2)
    .innerJoin(
      cloud_agent_worktrees,
      and(
        eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id),
        eq(cloud_agent_worktrees.version, 2),
        isNull(cloud_agent_worktrees.deletion_started_at)
      )
    )
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, auth.principal.userId),
        isNull(cli_sessions_v2.parent_session_id),
        auth.principal.orgId === null
          ? isNull(cli_sessions_v2.organization_id)
          : eq(cli_sessions_v2.organization_id, auth.principal.orgId)
      )
    )
    .orderBy(desc(cli_sessions_v2.created_at))
    .limit(limit);
  return rows
    .filter(row => row.cloudAgentSessionId !== null)
    .map(row => ({
      id: row.cloudAgentSessionId ?? '',
      kiloSessionId: row.sessionId,
      status: 'idle',
    }));
}
