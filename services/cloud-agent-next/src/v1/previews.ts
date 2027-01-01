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
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import type { Env } from '../types.js';
import type { SandboxHandle } from './workspaces.js';
import { V1Failure, invalid } from './errors.js';
import { requireRunning } from './workspaces.js';

export type PreviewLink = { url: string; expiresAt: string };

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(value: T): Promise<Settled<Awaited<T>>> {
  return Promise.resolve(value).then(
    resolved => ({ ok: true, value: resolved }),
    (error: unknown) => ({ ok: false, error })
  );
}

function start<T>(run: () => T): Promise<Settled<Awaited<T>>> {
  try {
    return settle(run());
  } catch (error) {
    return Promise.resolve({ ok: false, error });
  }
}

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
  input: { port: number; path?: string }
): Promise<PreviewLink> {
  if (auth.factory)
    throw new V1Failure(403, 'insufficient_scope', 'Workflow previews are not permitted');
  requireRunning(handle);
  const entitlement = start(() =>
    assertWorkspaceEntitled(env, auth.principal, handle.runtime?.workspace ?? null)
  );
  const { sandboxId } = handle;
  const targetLookup = start(() =>
    getSandboxControlStub(env, sandboxId).previewTarget({
      ownerId: auth.principal.userId,
      organizationId: auth.principal.orgId,
      scopeId: handle.row.worktreeId,
    })
  );
  const secretRead = start(() => readCloudAgentStreamTicketSecret(env));

  const entitlementResult = await entitlement;
  if (!entitlementResult.ok) throw entitlementResult.error;

  const targetResult = await targetLookup;
  if (!targetResult.ok) throw targetResult.error;
  const target = targetResult.value;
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
  const secretResult = await secretRead;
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
  const ticket = await new SignJWT({
    type: 'stream_ticket',
    purpose: 'preview',
    userId: handle.row.userId,
    worktreeId: handle.row.worktreeId,
    port: input.port,
    ...(auth.principal.orgId === null ? {} : { organizationId: auth.principal.orgId }),
    allocationGeneration: target.allocationGeneration,
    credential: auth.previewCredential,
    nonce: crypto.randomUUID(),
  })
    .setProtectedHeader({ alg: 'HS384', typ: 'JWT' })
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .setAudience(UTS_PREVIEW_TICKET_AUDIENCE)
    .sign(new TextEncoder().encode(secret));
  const url = new URL(UTS_PREVIEW_OPEN_PATH, env.WORKER_URL);
  url.searchParams.set('ticket', ticket);
  if (input.path !== undefined) url.searchParams.set('path', input.path);
  return { url: url.toString(), expiresAt: new Date(expiresAt * 1000).toISOString() };
}
