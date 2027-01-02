import { V1_TERMINAL_CLIENT_PATH } from '../control-plane/sandbox/v1-terminals.js';
import { relaySockets } from '../preview/websocket-bridge.js';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import { getSandboxControlStub } from '../sandbox-control/stub.js';
import {
  SANDBOX_TERMINAL_CLOSE,
  SANDBOX_TERMINAL_LIMITS,
  sandboxTerminalIdSchema,
} from '../shared/sandbox-terminal-protocol.js';
import { assertWorkspaceEntitled } from './admission.js';
import type { V1Auth } from './auth.js';
import { V1Failure, invalid, notFound, parseBody, readJsonBody } from './errors.js';
import { json, type V1Handler } from './http.js';
import { claimIdempotency, readIdempotencyKey, replayResponse } from './idempotency.js';
import { controlError, requireReady } from './sandbox-ready.js';
import { closeTerminalResponseSchema, terminalCreateSchema } from './schemas.js';
import type { V1RouteId } from './scopes.js';
import { requireRunning, requireSandbox } from './workspaces.js';

type TerminalRouteId = Extract<V1RouteId, `${string} /v1/sandboxes/:id/terminals${string}`>;

const CREATE_BODY_BYTES = 16 * 1024;
/** How often an attached terminal proves its credential against live revocation state. */
const REVALIDATE_INTERVAL_MS = 60_000;
/** Total budget for proving a live credential and workspace entitlement. */
const REVALIDATION_TIMEOUT_MS = 10_000;

function terminalIdOf(value: string | undefined): string {
  const parsed = sandboxTerminalIdSchema.safeParse(value);
  if (!parsed.success) throw notFound('No such terminal');
  return parsed.data;
}

/** The DO answers a refused upgrade with `{code, message, retryable}`. */
async function refusedUpgradeDetails(response: Response): Promise<{
  code: string;
  message: string;
  retryable?: boolean;
}> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Not JSON; use the status alone.
  }
  const error = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  return {
    code: typeof error.code === 'string' ? error.code : 'terminal_unavailable',
    message: typeof error.message === 'string' ? error.message : 'The terminal could not connect',
    ...(typeof error.retryable === 'boolean' ? { retryable: error.retryable } : {}),
  };
}

function refusedUpgradeFailure(
  response: Response,
  error: { code: string; message: string; retryable?: boolean }
): V1Failure {
  const status = [400, 404, 409, 429].includes(response.status) ? response.status : 503;
  return new V1Failure(status, error.code, error.message, {
    ...(error.retryable === undefined ? {} : { retryable: error.retryable }),
  });
}

/**
 * A WebSocket client cannot read the status of a refused upgrade, so a terminal that is gone is
 * accepted and closed at once with 4004 and a replaced connection with 4000. The client then
 * stops instead of reconnecting to it.
 */
function terminalGone(): Response {
  return terminalClosed(SANDBOX_TERMINAL_CLOSE.notFound, 'No such terminal');
}

function terminalClosed(code: number, reason: string): Response {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(code, reason);
  return new Response(null, { status: 101, webSocket: pair[0] });
}

/** Answers a connect the DO refused: missing and replaced terminals close the socket; else HTTP. */
export async function connectRefusal(upstream: Response): Promise<Response> {
  if (upstream.status === 404) return terminalGone();
  const details = await refusedUpgradeDetails(upstream);
  if (details.code === 'conflict')
    return terminalClosed(SANDBOX_TERMINAL_CLOSE.replaced, 'Terminal connection replaced');
  throw refusedUpgradeFailure(upstream, details);
}

/**
 * Keeps the client socket only while its credential stays valid: closes at the credential's
 * expiry and when a periodic recheck finds it revoked. Both close with 4001, which tells the
 * client to reconnect with a new credential; the terminal itself keeps running. When the
 * caller supplies an entitlement recheck, a definitive denial closes with 1008 and any other
 * failure fails closed with the retryable 1013.
 */
export function relayAuthorized(
  client: WebSocket,
  upstream: WebSocket,
  auth: Pick<V1Auth, 'previewCredential' | 'revalidate'>,
  checkEntitlement?: (signal?: AbortSignal) => Promise<void>
): void {
  // Null until the first check so a fresh worker's small performance.now cannot skip
  // revalidation; the cadence uses a monotonic clock so wall-clock steps cannot postpone checks.
  let lastCheck: number | null = null;
  type GateResult = { action: 'allow' } | { action: 'close'; closeCode: number; reason: string };
  const expired: GateResult = {
    action: 'close',
    closeCode: SANDBOX_TERMINAL_CLOSE.reauthenticate,
    reason: 'Credential expired',
  };
  const expiredAfter = (result: GateResult): GateResult =>
    result.action === 'allow' && Date.now() >= auth.previewCredential.exp * 1000 ? expired : result;
  let pending: Promise<GateResult> | null = null;
  type LimitedResult<T> =
    | { kind: 'value'; value: T }
    | { kind: 'error'; error: unknown }
    | { kind: 'timeout' }
    | { kind: 'cancelled' };
  const runGateCheck = (relaySignal: AbortSignal | undefined): Promise<GateResult> => {
    const abort = new AbortController();
    const onRelayAbort = () => abort.abort();
    if (relaySignal?.aborted) abort.abort();
    else relaySignal?.addEventListener('abort', onRelayAbort, { once: true });
    // Races one check against its deadline or relay close, clearing the timer synchronously and
    // keeping a rejection handler attached so a late failure never goes unhandled.
    const limited = <T>(
      startWork: (signal: AbortSignal) => Promise<T>,
      timeoutMs: number
    ): Promise<LimitedResult<T>> =>
      new Promise(resolve => {
        if (abort.signal.aborted) {
          resolve({ kind: 'cancelled' });
          return;
        }
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (result: LimitedResult<T>) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          timer = undefined;
          abort.signal.removeEventListener('abort', onAbort);
          resolve(result);
        };
        const onAbort = () => finish({ kind: 'cancelled' });
        abort.signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          finish({ kind: 'timeout' });
          abort.abort();
        }, timeoutMs);
        let work: Promise<T>;
        try {
          work = startWork(abort.signal);
        } catch (error) {
          finish({ kind: 'error', error });
          return;
        }
        work.then(
          value => finish({ kind: 'value', value }),
          error => finish({ kind: 'error', error })
        );
      });
    const work = async (): Promise<GateResult> => {
      // Measure the shared budget on a monotonic clock so wall-clock steps cannot stretch or
      // exhaust it; credential expiry still compares against wall-clock time below.
      const startedAt = performance.now();
      const revalidation = await limited(
        checkSignal => auth.revalidate(checkSignal),
        REVALIDATION_TIMEOUT_MS
      );
      if (revalidation.kind === 'cancelled') return { action: 'allow' };
      if (revalidation.kind !== 'value' || !revalidation.value) {
        if (revalidation.kind === 'value' && revalidation.value === false) {
          logControlDiagnostic(
            'cloud_agent_sandbox_v1_stream_terminated',
            { route: 'terminal', reason: 'credential_revoked' },
            'warn'
          );
          return {
            action: 'close',
            closeCode: SANDBOX_TERMINAL_CLOSE.reauthenticate,
            reason: 'Credential revoked',
          };
        }
        logControlDiagnostic(
          'cloud_agent_sandbox_v1_stream_terminated',
          { route: 'terminal', reason: 'revalidation_unavailable' },
          'warn'
        );
        return {
          action: 'close',
          closeCode: 1013,
          reason: 'Authorization check unavailable',
        };
      }
      if (checkEntitlement !== undefined) {
        if (abort.signal.aborted) return { action: 'allow' };
        const remaining = REVALIDATION_TIMEOUT_MS - Math.max(0, performance.now() - startedAt);
        const entitlement: LimitedResult<void> =
          remaining > 0
            ? await limited(checkSignal => checkEntitlement(checkSignal), remaining)
            : { kind: 'timeout' };
        if (entitlement.kind === 'cancelled') return { action: 'allow' };
        if (entitlement.kind !== 'value') {
          if (
            entitlement.kind === 'error' &&
            entitlement.error instanceof V1Failure &&
            entitlement.error.status === 403
          ) {
            logControlDiagnostic(
              'cloud_agent_sandbox_v1_stream_terminated',
              { route: 'terminal', reason: 'entitlement_revoked' },
              'warn'
            );
            return {
              action: 'close',
              closeCode: 1008,
              reason: 'Workspace compute entitlement revoked',
            };
          }
          logControlDiagnostic(
            'cloud_agent_sandbox_v1_stream_terminated',
            { route: 'terminal', reason: 'entitlement_unavailable' },
            'warn'
          );
          return {
            action: 'close',
            closeCode: 1013,
            reason: 'Entitlement check unavailable',
          };
        }
      }
      lastCheck = performance.now();
      return { action: 'allow' };
    };
    return work().finally(() => {
      relaySignal?.removeEventListener('abort', onRelayAbort);
    });
  };
  relaySockets(client, upstream, {
    maxFrameBytes: {
      bytes: SANDBOX_TERMINAL_LIMITS.frameBytes,
      reason: 'Terminal frame too large',
    },
    deadline: {
      atMs: auth.previewCredential.exp * 1000,
      closeCode: SANDBOX_TERMINAL_CLOSE.reauthenticate,
      reason: 'Credential expired',
    },
    gate: {
      intervalMs: REVALIDATE_INTERVAL_MS,
      check(signal) {
        const now = performance.now();
        if (Date.now() >= auth.previewCredential.exp * 1000) return expired;
        if (lastCheck !== null && now - lastCheck < REVALIDATE_INTERVAL_MS) {
          return { action: 'allow' };
        }
        if (pending !== null) return pending.then(expiredAfter);
        const run = runGateCheck(signal);
        pending = run;
        return run.then(expiredAfter).finally(() => {
          if (pending === run) pending = null;
        });
      },
    },
  });
}

export const terminalHandlers: Readonly<Record<TerminalRouteId, V1Handler>> = {
  'POST /v1/sandboxes/:id/terminals': async (c, auth) => {
    const id = c.req.param('id') ?? '';
    const body = parseBody(terminalCreateSchema, await readJsonBody(c.req.raw, CREATE_BODY_BYTES));
    const handle = await requireSandbox(c.env, auth, id);
    const key = readIdempotencyKey(c.req.raw);
    const claim =
      key === null
        ? null
        : await claimIdempotency(c.env, {
            userId: auth.principal.userId,
            orgId: auth.principal.orgId,
            operation: 'terminals.create',
            parentId: handle.row.worktreeId,
            key,
            intent: body,
          });
    if (claim?.kind === 'replay') return replayResponse(claim);
    try {
      const ready = await requireReady(c.env, auth, handle, c.req.raw);
      const terminalId = claim?.resourceId ?? crypto.randomUUID();
      const created = await ready.control.createWorkspaceTerminal({
        terminalId,
        cols: body.cols,
        rows: body.rows,
        ...(body.cwd === undefined ? {} : { cwd: body.cwd }),
      });
      if (!created.ok) throw controlError(created.error);
      const location = `/v1/sandboxes/${id}/terminals/${terminalId}`;
      const result = { terminalId, connectPath: `${location}/connect` };
      await claim?.complete({ status: 201, body: result, resourceId: terminalId });
      return json(result, 201, { location });
    } catch (error) {
      await claim?.fail();
      throw error;
    }
  },

  'GET /v1/sandboxes/:id/terminals/:tid/connect': async (c, auth) => {
    const id = c.req.param('id') ?? '';
    if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
      throw invalid('upgrade_required', 'Connect with a WebSocket upgrade');
    }
    const terminalId = terminalIdOf(c.req.param('tid'));
    const handle = await requireSandbox(c.env, auth, id);
    await assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null);
    // A connect never wakes the sandbox, and a stop ends every terminal: none is left to attach to.
    if (handle.status === 'stopped') return terminalGone();
    requireRunning(handle);
    const upstream = await getSandboxControlStub(c.env, handle.sandboxId).fetch(
      new Request(`https://sandbox-control${V1_TERMINAL_CLIENT_PATH}${terminalId}`, {
        headers: { Upgrade: 'websocket' },
      })
    );
    const upstreamSocket = upstream.webSocket;
    if (upstream.status !== 101 || upstreamSocket === null) return connectRefusal(upstream);
    const pair = new WebSocketPair();
    relayAuthorized(pair[1], upstreamSocket, auth, () =>
      assertWorkspaceEntitled(c.env, auth.principal, handle.runtime?.workspace ?? null)
    );
    return new Response(null, { status: 101, webSocket: pair[0] });
  },

  'DELETE /v1/sandboxes/:id/terminals/:tid': async (c, auth) => {
    const id = c.req.param('id') ?? '';
    const terminalId = terminalIdOf(c.req.param('tid'));
    const handle = await requireSandbox(c.env, auth, id, 'cleanup');
    if (handle.status === 'stopped') throw notFound('No such terminal');
    requireRunning(handle);
    const closed = await handle.control.closeWorkspaceTerminal(terminalId);
    if (!closed.ok) throw controlError(closed.error);
    return json(closeTerminalResponseSchema.parse({ closed: true }));
  },
};
