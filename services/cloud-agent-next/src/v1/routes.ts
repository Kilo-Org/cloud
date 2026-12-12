import { createMessageId } from '../session/message-id.js';
import type { Hono } from 'hono';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { getPgDb } from '../db/pg.js';
import { deleteSandboxV1Chat } from '../router/handlers/hosted-workspace-mutations.js';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { readWorktreeSessionManifest } from '@kilocode/worker-utils/cloud-agent-hosted-common';
import { diagnosticCause, logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';
import { requestContext } from '../request-context.js';
import { authenticateV1, type V1Auth } from './auth.js';
import { readChangeFile, readChangesCapture } from './changes.js';
import type { V1Size } from './admission.js';
import {
  assertSandboxV1Enabled,
  assertWorkspaceEntitled,
  assertWorkspaceInputOwnership,
  entitledProviders,
  PROVIDER_SIZES,
  sandboxV1Enabled,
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
  invalid,
  notFound,
  parseBody,
  parseQuery,
  readJsonBody,
  v1Error,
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
  optionsSchema,
  sandboxListQuerySchema,
  sandboxListResponseSchema,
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
  sandboxInfo,
  startOutcome,
  startSandbox,
  stopSandbox,
  type SandboxHandle,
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
import { V1_ENTITLEMENT_EXEMPT_ROUTES, V1_ROUTES, V1_PUBLIC_ROUTE_IDS } from './scopes.js';
import { v1OpenApiDocument } from './openapi.js';
import { json, rememberAuth, requireAuth, type V1Handler } from './http.js';
import { chatFeedHandlers } from './chat-feed-routes.js';
import { environmentHandlers } from './environments.js';
import { environmentBuildHandlers } from './environment-builds.js';
import { profileHandlers } from './profiles.js';

const SANDBOX_BODY_BYTES = 64 * 1024;
const EXEC_BODY_BYTES = 128 * 1024;
const FILE_BYTES = 10 * 1024 * 1024;

function accepted(
  input: { operationId: string; retryAfterSeconds: number; generation: string; status?: string },
  location: string
): Response {
  return json(
    {
      operationId: input.operationId,
      generation: input.generation,
      status: input.status ?? 'accepted',
    },
    202,
    {
      location,
      'retry-after': String(input.retryAfterSeconds),
    }
  );
}

/** The request's `Prefer: wait=N` clamped to 0..20 seconds. */
function preferWaitSeconds(request: Request): number {
  const value = request.headers.get('prefer');
  if (value === null) return 0;
  const match = /wait=(\d{1,3})/i.exec(value);
  if (match === null) return 0;
  return Math.min(20, Math.max(0, Number(match[1])));
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * The active-compute gate: a stopped sandbox may be woken and held for `Prefer: wait`, and a
 * sandbox that is still starting answers `503 sandbox_starting` with `dispatched: false`.
 */
async function requireReady(
  env: Env,
  auth: V1Auth,
  ready: SandboxHandle,
  request: Request
): Promise<SandboxHandle> {
  // The caller already resolved and checked this workspace; do not repeat the ownership read and
  // summary just to learn it is running. A wake or a wait reloads it as the state changes.
  let handle = ready;
  if (handle.status === 'running') return handle;
  if (handle.status !== 'stopped' && handle.status !== 'starting') {
    requireRunning(handle);
  }
  if (handle.status === 'stopped') {
    await startSandbox(env, auth, handle);
    handle = await requireSandbox(env, auth, handle.row.worktreeId);
    const started = startOutcome(handle);
    if (started !== null) return started;
  }
  const wait = preferWaitSeconds(request);
  if (wait > 0) {
    const deadline = Date.now() + wait * 1000;
    while (Date.now() < deadline) {
      await sleep(400);
      handle = await requireSandbox(env, auth, handle.row.worktreeId);
      const polled = startOutcome(handle);
      if (polled !== null) return polled;
    }
  }
  throw new V1Failure(503, 'sandbox_starting', 'The sandbox is starting', {
    retryable: true,
    retryAfterSeconds: 2,
    details: { dispatched: false, sandbox: sandboxInfo(handle.row, handle.runtime) },
  });
}

function controlError(
  error: { code: string; message: string; retryable: boolean } | undefined
): V1Failure {
  if (error === undefined) {
    return new V1Failure(503, 'sandbox_unavailable', 'The sandbox is unavailable', {
      retryable: true,
      retryAfterSeconds: 2,
    });
  }
  if (error.code === 'sandbox_not_running' || error.code === 'not_ready') {
    return new V1Failure(409, 'sandbox_not_running', error.message, {
      retryable: error.retryable,
    });
  }
  if (error.code === 'idempotency_conflict' || error.code === 'conflict') {
    return new V1Failure(409, error.code, error.message);
  }
  if (error.code === 'idempotency_in_progress') {
    return new V1Failure(409, error.code, error.message, { retryable: true, retryAfterSeconds: 1 });
  }
  if (error.code === 'quota_exceeded' || error.code === 'container_limit_reached') {
    return new V1Failure(403, 'quota_exceeded', error.message);
  }
  if (error.code === 'invalid_path') return invalid('invalid_path', error.message);
  if (error.code === 'payload_too_large') {
    return new V1Failure(413, 'payload_too_large', error.message);
  }
  if (error.code === 'not_found') return notFound(error.message);
  return new V1Failure(
    error.retryable ? 503 : 400,
    error.code,
    error.message,
    error.retryable ? { retryable: true, retryAfterSeconds: 2 } : {}
  );
}

function idempotentHeaders(key: string | null): Record<string, string> {
  return key === null ? {} : { 'idempotency-key': key };
}

/** Registers every `/v1` route. The route table and the scope map are the same list. */
export function registerV1Routes(app: Hono<HonoContext>): void {
  const handlers: Readonly<Record<V1RouteId, V1Handler>> = {
    ...chatFeedHandlers,
    ...environmentHandlers,
    ...environmentBuildHandlers,
    ...profileHandlers,
    'GET /v1/openapi.json': async () =>
      json(v1OpenApiDocument(), 200, { 'cache-control': 'public, max-age=300' }),

    'GET /v1/me': async c => {
      const auth = requireAuth(c);
      return json(
        meSchema.parse({
          userId: auth.principal.userId,
          organizationId: auth.principal.orgId,
          scope: auth.scope,
          sandboxApiEnabled: sandboxV1Enabled(c.env, auth.principal),
        })
      );
    },

    'GET /v1/sandboxes/options': async c => {
      const auth = requireAuth(c);
      const providers = await entitledProviders(c.env, auth.principal);
      return json(
        optionsSchema.parse({
          providers: providers.map(provider => ({
            provider: provider.provider,
            persistence: provider.persistence,
            sizes: Object.keys(PROVIDER_SIZES[provider.provider]) as V1Size[],
          })),
          defaultProvider: providers[0]?.provider ?? null,
          idleTimeoutSeconds: { min: 60, max: 1800, default: 600 },
        })
      );
    },

    'POST /v1/sandboxes': async c => {
      const auth = requireAuth(c);
      const body = parseBody(
        createSandboxSchema,
        await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES)
      );
      await assertWorkspaceInputOwnership(c.env, auth.principal, body);
      const repositories = body.repositories ?? [];
      if (body.environmentId === undefined && repositories.length > 1) {
        throw invalid('unsupported_repositories', 'One repository per sandbox is supported');
      }
      const key = readIdempotencyKey(c.req.raw);
      const claim =
        key === null
          ? null
          : await claimIdempotency(c.env, {
              userId: auth.principal.userId,
              orgId: auth.principal.orgId,
              operation: 'sandboxes.create',
              key,
              intent: body,
              // The stored answer may be an R2 artifact. Check the sandbox still
              // exists for this caller before the artifact is read, so a delete
              // replays the route's 404 rather than an unavailable artifact.
              beforeReplay: async resourceId => {
                if (resourceId === null) return;
                const { loadWorkspaceForOwner } = await import('./admission.js');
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

    'GET /v1/sandboxes': async c => {
      const auth = requireAuth(c);
      const query = parseQuery(sandboxListQuerySchema, new URL(c.req.url));
      const page = await listSandboxes(c.env, auth, { ...query, limit: query.limit ?? 25 });
      return json(sandboxListResponseSchema.parse(page));
    },

    'GET /v1/sandboxes/:id': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const handle = await requireSandbox(c.env, auth, id);
      return json(sandboxInfo(handle.row, handle.runtime));
    },

    'PATCH /v1/sandboxes/:id': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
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

    'DELETE /v1/sandboxes/:id': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const handle = await requireSandbox(c.env, auth, id, 'cleanup');
      await deleteSandbox(c.env, auth, handle);
      return accepted(
        {
          operationId: crypto.randomUUID(),
          retryAfterSeconds: 2,
          generation: crypto.randomUUID(),
          status: 'deleting',
        },
        `/v1/sandboxes/${publicSandboxId(handle.row.worktreeId)}`
      );
    },

    'POST /v1/sandboxes/:id/start': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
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

    'POST /v1/sandboxes/:id/stop': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const handle = await requireSandbox(c.env, auth, id, 'cleanup');
      const result = await stopSandbox(handle);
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

    'GET /v1/sandboxes/:id/changes': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const handle = await requireSandbox(c.env, auth, id);
      const workspace = handle.runtime?.workspace ?? null;
      await assertWorkspaceEntitled(c.env, auth.principal, workspace);
      return json(
        changesCaptureSchema.parse(
          await readChangesCapture(c.env, auth, handle.row.worktreeId, workspace)
        )
      );
    },

    'GET /v1/sandboxes/:id/changes/file': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const url = new URL(c.req.url);
      const query = parseQuery(changesFileQuerySchema, url);
      const handle = await requireSandbox(c.env, auth, id);
      const workspace = handle.runtime?.workspace ?? null;
      await assertWorkspaceEntitled(c.env, auth.principal, workspace);
      return await readChangeFile(c.env, auth, handle.row.worktreeId, workspace, query);
    },

    'GET /v1/sandboxes/:id/audit': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const url = new URL(c.req.url);
      parseQuery(auditQuerySchema, url);
      await requireSandbox(c.env, auth, id);
      // This API records every refusal and lifecycle change in Axiom; the durable audit store lands
      // with the config and build surface. The endpoint is passive and answers an empty page.
      return json({ items: [], nextCursor: null });
    },

    'POST /v1/sandboxes/:id/previews': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const body = parseBody(previewSchema, await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES));
      const handle = await requireSandbox(c.env, auth, id);
      return json(await createPreview(c.env, auth, handle, body), 201);
    },

    'POST /v1/sandboxes/:id/processes': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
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
        await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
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

    'GET /v1/sandboxes/:id/processes': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const handle = await requireSandbox(c.env, auth, id);
      await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
      const processes = await handle.control.getWorkspaceProcesses();
      return json({ items: processes.map(processInfo) });
    },

    'GET /v1/sandboxes/:id/processes/:pid': async c => {
      const id = c.req.param('id') ?? '';
      const pid = c.req.param('pid') ?? '';
      const auth = requireAuth(c);
      const handle = await requireSandbox(c.env, auth, id);
      await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
      const processes = await handle.control.getWorkspaceProcesses();
      const process = processes.find(item => item.pid === pid);
      if (process === undefined) throw notFound('No such process');
      return json(processInfo(process));
    },

    'GET /v1/sandboxes/:id/processes/:pid/output': async c => {
      const id = c.req.param('id') ?? '';
      const pid = c.req.param('pid') ?? '';
      const auth = requireAuth(c);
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

    'POST /v1/sandboxes/:id/processes/:pid/signal': async c => {
      const id = c.req.param('id') ?? '';
      const pid = c.req.param('pid') ?? '';
      const auth = requireAuth(c);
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

    'POST /v1/sandboxes/:id/exec': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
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
        return streamExec(handle.control, auth, claim.resourceId, {
          'idempotent-replayed': 'true',
        });
      }
      try {
        await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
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

    'GET /v1/sandboxes/:id/files': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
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

    'PUT /v1/sandboxes/:id/files': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const query = parseQuery(fileQuerySchema, new URL(c.req.url));
      const handle = await requireSandbox(c.env, auth, id);
      await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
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

    'DELETE /v1/sandboxes/:id/files': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const query = parseQuery(fileReadQuerySchema, new URL(c.req.url));
      const handle = await requireSandbox(c.env, auth, id);
      await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
      const ready = await requireReady(c.env, auth, handle, c.req.raw);
      const removed = await ready.control.removeWorkspacePath(query.path);
      if (!removed.ok) throw controlError(removed.error);
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    },

    'GET /v1/sandboxes/:id/files/list': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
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

    'POST /v1/sandboxes/:id/chats': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const body = parseBody(createChatSchema, await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES));
      if (body.model === undefined) throw invalid('model_required', 'A model is required');
      const handle = await requireSandbox(c.env, auth, id);
      const key = readIdempotencyKey(c.req.raw);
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
        await assertBalance(c.env, auth);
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

    'GET /v1/sandboxes/:id/chats': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const handle = await requireSandbox(c.env, auth, id);
      const rows = await listChatsForWorktree(c.env, auth, handle.row.worktreeId);
      return json(workspaceChatListResponseSchema.parse({ items: rows }));
    },

    'GET /v1/chats': async c => {
      const auth = requireAuth(c);
      const query = parseQuery(chatListQuerySchema, new URL(c.req.url));
      const items = await listChats(c.env, auth, query.limit ?? 25);
      return json({ items });
    },

    'GET /v1/chats/:id': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const chat = await requireChat(c.env, auth, id);
      return json(await getChat(chat));
    },

    'DELETE /v1/chats/:id': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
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
              generation: operationKey,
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

    'POST /v1/chats/:id/messages': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const body = parseBody(sendMessageSchema, await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES));
      if (body.model === undefined) throw invalid('model_required', 'A model is required');
      const chat = await requireChat(c.env, auth, id);
      const row = await requireSandbox(c.env, auth, chat.worktreeId);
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
        await assertBalance(c.env, auth);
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
        throw error;
      }
    },

    'GET /v1/chats/:id/turns/:messageId': async c => {
      const id = c.req.param('id') ?? '';
      const messageId = c.req.param('messageId') ?? '';
      const auth = requireAuth(c);
      const chat = await requireChat(c.env, auth, id);
      const turn = await getTurn(chat, messageId);
      if (turn === null) throw notFound('No such turn');
      return json(turn);
    },

    'GET /v1/chats/:id/interactions': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const chat = await requireChat(c.env, auth, id);
      return json(interactionsResponse.parse({ items: await getInteractions(chat) }));
    },

    'POST /v1/chats/:id/interactions/:iid/reply': async c => {
      const id = c.req.param('id') ?? '';
      const iid = c.req.param('iid') ?? '';
      const auth = requireAuth(c);
      const body = parseBody(
        replyInteractionSchema,
        await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES)
      );
      const chat = await requireChat(c.env, auth, id);
      const row = await requireSandbox(c.env, auth, chat.worktreeId);
      await assertWorkspaceEntitled(c.env, auth.principal, row.runtime?.workspace ?? null);
      await assertBalance(c.env, auth);
      await replyInteraction(c.env, auth, chat, iid, body.answers, requestContext(c));
      return json({ replied: true });
    },

    'POST /v1/chats/:id/interactions/:iid/reject': async c => {
      const id = c.req.param('id') ?? '';
      const iid = c.req.param('iid') ?? '';
      const auth = requireAuth(c);
      parseBody(rejectInteractionSchema, await readJsonBody(c.req.raw, SANDBOX_BODY_BYTES));
      const chat = await requireChat(c.env, auth, id);
      await rejectInteraction(c.env, auth, chat, iid, requestContext(c));
      return json({ rejected: true });
    },

    'POST /v1/chats/:id/interrupt': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const chat = await requireChat(c.env, auth, id);
      return json(await interruptChat(chat));
    },

    'POST /v1/chats/:id/stop': async c => {
      const id = c.req.param('id') ?? '';
      const auth = requireAuth(c);
      const chat = await requireChat(c.env, auth, id);
      return json(await stopChat(chat));
    },
  };

  for (const route of V1_ROUTES) {
    const handler = handlers[route.id];
    const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
    app[method](route.path, async c => {
      try {
        if (route.id !== 'GET /v1/openapi.json') {
          const auth = await authenticateV1(c.env, c.req.raw, route.id, requestContext(c));
          rememberAuth(c.req.raw, auth);
          if (auth !== null && !V1_ENTITLEMENT_EXEMPT_ROUTES.has(route.id)) {
            assertSandboxV1Enabled(c.env, auth.principal);
          }
        }
        return await handler(c);
      } catch (error) {
        return handleFailure(route.id, error);
      }
    });
  }
}

const ROUTE_REFUSALS = new Set([
  'invalid_json',
  'invalid_request',
  'invalid_path',
  'invalid_idempotency_key',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'idempotency_conflict',
  'idempotency_key_required',
  'payload_too_large',
  'sandbox_not_running',
  'sandbox_starting',
  'file_exists',
  'revision_mismatch',
  'model_required',
  // Configuration refusals: a saved environment or profile is refused before a write.
  'invalid_repository',
  'invalid_allocation',
  'allocation_not_offered',
  'aws_compute_not_ready',
  'insufficient_role',
  'environment_exists',
  'configuration_conflict',
  'precondition_failed',
  'profile_exists',
  'profile_in_use',
  'build_unsupported',
  'build_in_progress',
  'build_revision_changed',
  'build_cleanup_pending',
  'build_repository_unauthorized',
  'build_billing_blocked',
  'build_container_limit_reached',
  'build_network_secrets_require_cloudflare',
  'build_network_secret_configuration_invalid',
  // Sandbox refusals: an environment, profile or placement that cannot serve this request.
  'environment_access_denied',
  'environment_not_ready',
  'environment_unavailable',
  'environment_changed',
  'environment_secret_protection_unavailable',
  'environment_secrets_unavailable',
  'profile_access_denied',
  'profile_unavailable',
  'repositories_not_in_environment',
  'unsupported_environment_allocation',
  'unsupported_repository_platform',
  'unsupported_repositories',
  'unsupported_allocation',
  'invalid_network_secrets',
  'egress_allowlist_too_large',
  'workspace_conflict',
]);

function handleFailure(routeId: V1RouteId, error: unknown): Response {
  const route = diagnosticCause(routeId);
  if (error instanceof TRPCError) {
    const status =
      error.code === 'FORBIDDEN'
        ? 403
        : error.code === 'NOT_FOUND'
          ? 404
          : error.code === 'CONFLICT'
            ? 409
            : error.code === 'BAD_REQUEST'
              ? 400
              : error.code === 'SERVICE_UNAVAILABLE'
                ? 503
                : 500;
    logControlDiagnostic(
      'cloud_agent_sandbox_v1_failure',
      { route, reason: error.code, status },
      status >= 500 ? 'error' : 'warn'
    );
    return v1Error(status, 'sandbox_operation_refused', error.message);
  }
  if (error instanceof V1Failure) {
    if (error.status >= 500 || ROUTE_REFUSALS.has(error.code)) {
      logControlDiagnostic(
        'cloud_agent_sandbox_v1_failure',
        { route, reason: error.code, status: error.status },
        error.status >= 500 ? 'error' : 'warn'
      );
    }
    return error.response();
  }
  logControlDiagnostic(
    'cloud_agent_sandbox_v1_failure',
    {
      route,
      reason: 'internal_error',
      error: error instanceof Error ? error.name : typeof error,
    },
    'error'
  );
  return v1Error(500, 'internal_error', 'An internal error occurred');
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

async function assertBalance(env: Env, auth: V1Auth): Promise<void> {
  const { assertBillableBalance } = await import('./admission.js');
  await assertBillableBalance(env, auth.token, auth.principal.orgId);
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
  const organizationId = auth.principal.orgId;
  const ownership = and(
    eq(cloud_agent_worktrees.version, 2),
    eq(cloud_agent_worktrees.kilo_user_id, auth.principal.userId),
    organizationId === null
      ? isNull(cloud_agent_worktrees.organization_id)
      : eq(cloud_agent_worktrees.organization_id, organizationId),
    isNull(cloud_agent_worktrees.deletion_started_at),
    isNull(cloud_agent_worktrees.deletion_completed_at)
  );
  const workspaces = await db
    .select({ sessionManifest: cloud_agent_worktrees.session_manifest })
    .from(cloud_agent_worktrees)
    .where(ownership);
  const manifestChats = workspaces.flatMap(workspace =>
    readWorktreeSessionManifest(workspace.sessionManifest).entries.map(entry => ({
      id: entry.cloudAgentSessionId,
      kiloSessionId: entry.sessionId,
      created: Date.parse(entry.createdAt),
    }))
  );
  const listed = new Set(manifestChats.map(chat => chat.kiloSessionId));
  const rows = await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      created: cli_sessions_v2.created_at,
    })
    .from(cli_sessions_v2)
    .innerJoin(
      cloud_agent_worktrees,
      and(eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id), ownership)
    )
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, auth.principal.userId),
        organizationId === null
          ? isNull(cli_sessions_v2.organization_id)
          : eq(cli_sessions_v2.organization_id, organizationId),
        isNull(cli_sessions_v2.parent_session_id)
      )
    )
    .orderBy(desc(cli_sessions_v2.created_at))
    .limit(limit + manifestChats.length);
  const historical = rows
    .filter(row => row.cloudAgentSessionId !== null && !listed.has(row.sessionId))
    .map(row => ({
      id: row.cloudAgentSessionId ?? '',
      kiloSessionId: row.sessionId,
      created: Date.parse(row.created),
    }));
  return [...manifestChats, ...historical]
    .sort((left, right) => right.created - left.created)
    .slice(0, limit)
    .map(({ id, kiloSessionId }) => ({ id, kiloSessionId, status: 'idle' }));
}

export { V1_PUBLIC_ROUTE_IDS };
