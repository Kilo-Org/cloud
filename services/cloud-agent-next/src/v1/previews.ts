import {
  UTS_PREVIEW_OPEN_PATH,
  UTS_PREVIEW_TICKET_AUDIENCE,
  UTS_TICKET_LIFETIME_SECONDS,
} from '@kilocode/uts-contracts';
import type { V1Auth } from './auth.js';
import { assertWorkspaceEntitled } from './admission.js';
import { getSandboxControlStub } from '../sandbox-control/stub.js';
import { SignJWT } from 'jose';
import { readCloudAgentStreamTicketSecret } from '../secrets.js';
import { isReservedPreviewPort } from '../shared/reserved-ports.js';
import { streamTicketPayloadSchema, type StreamTicketPayload } from '../shared/entry-ticket.js';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import type { PreviewTargetResult } from '../control-plane/sandbox/preview-target.js';
import type { Env } from '../types.js';
import type { PreviewResponse } from './schemas.js';
import type { SandboxHandle } from './workspaces.js';
import { V1Failure, invalid } from './errors.js';
import { requireRunning } from './workspaces.js';

export type PreviewLink = PreviewResponse;

/**
 * Mints the 60-second, single-use entry link for one listening port. The ticket is the same
 * signed `stream_ticket` the web app mints, so the preview host validates it unchanged; the
 * nonce is consumed at the entry, never here. A stopped sandbox is refused with
 * `409 sandbox_not_running` because previews never wake compute.
 */
export async function createPreview(
  env: Env,
  auth: V1Auth,
  handle: SandboxHandle,
  input: { port: number; path?: string; signal?: AbortSignal },
  signal?: AbortSignal
): Promise<PreviewLink> {
  const abortSignal = signal ?? input.signal;
  if (auth.factory)
    throw new V1Failure(403, 'insufficient_scope', 'Workflow previews are not permitted');
  requireRunning(handle);
  const entitlement = assertWorkspaceEntitled(
    env,
    auth.principal,
    handle.runtime?.workspace ?? null
  );
  const { sandboxId } = handle;
  const targetOutcome = lookupPreviewTarget(env, auth, handle, sandboxId, abortSignal).then(
    value => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
  const secretOutcome = readCloudAgentStreamTicketSecret(env).then(
    value => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
  await entitlement;
  const targetResult = await targetOutcome;
  if (!targetResult.ok) {
    if (abortSignal?.aborted) throw requestAborted();
    throw targetResult.error;
  }
  const { value: target } = targetResult;
  if (target.status !== 'ok' || target.allocationGeneration === undefined) {
    throw new V1Failure(409, 'sandbox_not_running', 'The sandbox is not ready for this preview');
  }
  const { provider } = target.coordinates;
  if (isReservedPreviewPort(provider, input.port)) {
    logControlDiagnostic(
      'cloud_agent_sandbox_v1_preview_refused',
      { reason: 'reserved_port', provider },
      'warn'
    );
    throw invalid('reserved_port', 'That port is reserved for the sandbox runtime');
  }
  if (env.WORKER_URL === undefined || env.WORKER_URL === '') {
    throw new V1Failure(503, 'preview_unavailable', 'Previews are not configured', {
      retryable: true,
      retryAfterSeconds: 2,
    });
  }
  if (env.PREVIEW_HOST_SUFFIX === undefined || env.PREVIEW_HOST_SUFFIX === '') {
    throw new V1Failure(503, 'preview_unavailable', 'Previews are not configured', {
      retryable: true,
      retryAfterSeconds: 2,
    });
  }
  const secretResult = await secretOutcome;
  if (!secretResult.ok) throw secretResult.error;
  const secret = secretResult.value;
  if (!secret) {
    throw new V1Failure(503, 'preview_unavailable', 'Previews are not configured', {
      retryable: true,
      retryAfterSeconds: 2,
    });
  }
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = Math.min(issuedAt + UTS_TICKET_LIFETIME_SECONDS, auth.previewCredential.exp);
  const claims = streamTicketPayloadSchema.parse({
    type: 'stream_ticket',
    purpose: 'preview',
    userId: handle.row.userId,
    worktreeId: handle.row.worktreeId,
    port: input.port,
    ...(auth.principal.orgId === null ? {} : { organizationId: auth.principal.orgId }),
    allocationGeneration: target.allocationGeneration,
    credential: auth.previewCredential,
    nonce: crypto.randomUUID(),
    iat: issuedAt,
    exp: expiresAt,
    aud: UTS_PREVIEW_TICKET_AUDIENCE,
  } satisfies StreamTicketPayload);
  const ticket = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS384', typ: 'JWT' })
    .sign(new TextEncoder().encode(secret));
  const url = new URL(UTS_PREVIEW_OPEN_PATH, env.WORKER_URL);
  url.searchParams.set('ticket', ticket);
  if (input.path !== undefined) url.searchParams.set('path', input.path);
  return { url: url.toString(), expiresAt: new Date(expiresAt * 1000).toISOString() };
}

const PREVIEW_TARGET_TIMEOUT_MS = 5_000;

function requestAborted(): V1Failure {
  return new V1Failure(499, 'request_aborted', 'The request was aborted', { retryable: false });
}

/**
 * Resolves the preview target through one bounded Durable Object call, so a stalled or evicted
 * control plane cannot hold the request open and its transport detail never reaches the caller.
 */
async function lookupPreviewTarget(
  env: Env,
  auth: V1Auth,
  handle: SandboxHandle,
  sandboxId: string,
  signal: AbortSignal | undefined
): Promise<PreviewTargetResult> {
  const deadlineAt = Date.now() + PREVIEW_TARGET_TIMEOUT_MS;
  try {
    return await withCallScope<PreviewTargetResult>({ deadlineAt, signal }, async () => {
      const target = await getSandboxControlStub(env, sandboxId, {
        retry: stubRetryForDeadline(deadlineAt),
      }).previewTarget({
        ownerId: auth.principal.userId,
        organizationId: auth.principal.orgId,
        scopeId: handle.row.worktreeId,
      });
      return target;
    });
  } catch (error) {
    if (signal?.aborted) throw requestAborted();
    if (error instanceof V1Failure) throw error;
    logControlDiagnostic(
      'cloud_agent_sandbox_v1_preview_unavailable',
      { reason: 'target_lookup_failed', error: error instanceof Error ? error.name : typeof error },
      'warn'
    );
    throw new V1Failure(
      503,
      'preview_unavailable',
      'The preview is unavailable; retry the request',
      { retryable: true, retryAfterSeconds: 1 }
    );
  }
}
