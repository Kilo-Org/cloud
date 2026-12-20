/**
 * Authenticated internal-service HTTP calls into the Cloud Agent Worker.
 * The browser-facing tRPC client lives in `./cloud-agent-client`; these
 * `/internal/...` endpoints require a service credential.
 */
import 'server-only';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE,
  STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ,
} from '@kilocode/sts-contracts';
import { cloudAgentInternalAuth } from './sender-auth';
import { fetchWithinBudget, readJsonWithinBudget, untilAborted } from '@/lib/bounded-service-fetch';
import { approvalKeySchema } from '@kilocode/app-shared/approval-key';
import * as z from 'zod';

const CLOUD_AGENT_NEXT_API_URL = getEnvVariable('CLOUD_AGENT_NEXT_API_URL') || '';

/**
 * Close live Cloud Agent stream sockets for a removed organization member.
 * Best-effort: callers log and continue on failure so member removal never
 * fails because stream close failed.
 */
export async function closeCloudAgentOrgStreams(
  userId: string,
  organizationId: string
): Promise<void> {
  const response = await fetch(`${CLOUD_AGENT_NEXT_API_URL}/internal/streams/close`, {
    method: 'POST',
    ...(await cloudAgentInternalAuth(
      CLOUD_AGENT_NEXT_API_URL,
      STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE,
      true
    )),
    body: JSON.stringify({ userId, organizationId }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(
      `Cloud Agent stream close failed: ${response.status} ${response.statusText}${errorText ? ` - ${errorText}` : ''}`
    );
  }
}

// Optional enrichment that runs after the active-session read inside the native
// widget route's ten-second deadline: a slow identity read drops only the key.
// The fetch and the body read share this budget.
const WIDGET_APPROVAL_KEY_BUDGET_MS = 1_500;

const widgetApprovalKeyResponseSchema = z.object({
  approvalKey: approvalKeySchema,
  // Absent when an older Worker answers; the session card then shows no command.
  command: z.string().max(60).nullable().optional(),
});

const widgetApprovalKeysResponseSchema = z.object({
  approvals: z.array(widgetApprovalKeyResponseSchema),
});

/** The approval binding and the pending request's command, both null when none waits. */
export type CloudAgentWidgetApproval = { approvalKey: string | null; command: string | null };

/** One owned session named in a batched widget approval read. */
export type CloudAgentWidgetApprovalKeyRequest = {
  kiloSessionId: string;
  cloudAgentSessionId: string;
};

/** Worker cap on the sessions named in one batched approval read. */
const WIDGET_APPROVAL_KEYS_BATCH_LIMIT = 200;

/** Concurrent single-session requests per 404 fallback wave. */
const WIDGET_APPROVAL_KEY_FALLBACK_CONCURRENCY = 8;

type WidgetApprovalAuth = Awaited<ReturnType<typeof cloudAgentInternalAuth>>;

type WidgetApprovalBudget = {
  signal: AbortSignal;
  readDeadlineAt: number;
  auth?: Promise<WidgetApprovalAuth>;
  dispose: () => void;
};

function createWidgetApprovalBudget(signal: AbortSignal | undefined): WidgetApprovalBudget {
  // An explicit controller (not AbortSignal.timeout) keeps the deadline on the
  // same timer implementation the rest of the budget uses and lets the caller
  // clear it as soon as the read settles.
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, WIDGET_APPROVAL_KEY_BUDGET_MS);
  return {
    signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    readDeadlineAt: Date.now() + WIDGET_APPROVAL_KEY_BUDGET_MS,
    dispose: () => clearTimeout(timer),
  };
}

function widgetApprovalAuth(budget: WidgetApprovalBudget): Promise<WidgetApprovalAuth> {
  budget.auth ??= untilAborted(
    cloudAgentInternalAuth(
      CLOUD_AGENT_NEXT_API_URL,
      STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ,
      true
    ),
    budget.signal
  );
  return budget.auth;
}

const noWidgetApproval = (): CloudAgentWidgetApproval => ({
  approvalKey: null,
  command: null,
});

async function sendWidgetApprovalRequest(
  path: string,
  body: unknown,
  budget: WidgetApprovalBudget
): Promise<Response> {
  // Acquiring the service credential spends the same budget as the request.
  budget.signal.throwIfAborted();
  const auth = await widgetApprovalAuth(budget);
  budget.signal.throwIfAborted();
  return fetchWithinBudget(`${CLOUD_AGENT_NEXT_API_URL}${path}`, {
    method: 'POST',
    ...auth,
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: budget.signal,
  });
}

async function readApprovalKeyWithinBudget(
  input: {
    userId: string;
    organizationId: string | null;
    kiloSessionId: string;
    cloudAgentSessionId: string;
  },
  budget: WidgetApprovalBudget,
  signal: AbortSignal | undefined
): Promise<CloudAgentWidgetApproval> {
  const response = await sendWidgetApprovalRequest('/internal/widgets/approval-key', input, budget);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Cloud Agent widget approval key failed: ${response.status}`);
  }
  const parsed = widgetApprovalKeyResponseSchema.parse(
    await readJsonWithinBudget(
      response,
      budget.readDeadlineAt - Date.now(),
      WIDGET_APPROVAL_KEY_BUDGET_MS,
      signal
    )
  );
  return { approvalKey: parsed.approvalKey, command: parsed.command ?? null };
}

/**
 * The binding of the oldest pending permission on one owned control-plane
 * session: SHA-256 of `JSON.stringify([kiloSessionId, permissionId])`, computed
 * in the Worker so the raw permission never reaches this process, plus that
 * request's command (one trimmed line, at most 60 characters) for the session
 * card. The Worker re-checks user, organization scope and the Kilo/cloud
 * session pairing; the key grants no authority. Bounded, and throws on any
 * non-OK answer so the caller can drop the identity while keeping counts.
 */
export async function readCloudAgentWidgetApprovalKey(
  input: {
    userId: string;
    organizationId: string | null;
    kiloSessionId: string;
    cloudAgentSessionId: string;
  },
  signal?: AbortSignal
): Promise<CloudAgentWidgetApproval> {
  const budget = createWidgetApprovalBudget(signal);
  try {
    return await readApprovalKeyWithinBudget(input, budget, signal);
  } finally {
    budget.dispose();
  }
}

async function readApprovalKeysChunk(
  scope: { userId: string; organizationId: string | null },
  sessions: readonly CloudAgentWidgetApprovalKeyRequest[],
  budget: WidgetApprovalBudget,
  signal: AbortSignal | undefined
): Promise<CloudAgentWidgetApproval[]> {
  const response = await sendWidgetApprovalRequest(
    '/internal/widgets/approval-keys',
    { ...scope, sessions },
    budget
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 404) {
      return readApprovalKeysFallback(scope, sessions, budget, signal);
    }
    throw new Error(`Cloud Agent widget approval keys failed: ${response.status}`);
  }
  const parsed = widgetApprovalKeysResponseSchema.parse(
    await readJsonWithinBudget(
      response,
      budget.readDeadlineAt - Date.now(),
      WIDGET_APPROVAL_KEY_BUDGET_MS,
      signal
    )
  );
  if (parsed.approvals.length !== sessions.length) {
    throw new Error('Cloud Agent widget approval keys response size mismatch');
  }
  return parsed.approvals.map(approval => ({
    approvalKey: approval.approvalKey,
    command: approval.command ?? null,
  }));
}

async function readApprovalKeysFallback(
  scope: { userId: string; organizationId: string | null },
  sessions: readonly CloudAgentWidgetApprovalKeyRequest[],
  budget: WidgetApprovalBudget,
  signal: AbortSignal | undefined
): Promise<CloudAgentWidgetApproval[]> {
  const approvals: CloudAgentWidgetApproval[] = [];
  for (
    let offset = 0;
    offset < sessions.length;
    offset += WIDGET_APPROVAL_KEY_FALLBACK_CONCURRENCY
  ) {
    const waveApprovals = await Promise.all(
      sessions.slice(offset, offset + WIDGET_APPROVAL_KEY_FALLBACK_CONCURRENCY).map(session =>
        readApprovalKeyWithinBudget(
          {
            userId: scope.userId,
            organizationId: scope.organizationId,
            kiloSessionId: session.kiloSessionId,
            cloudAgentSessionId: session.cloudAgentSessionId,
          },
          budget,
          signal
        )
      )
    );
    approvals.push(...waveApprovals);
  }
  return approvals;
}

/**
 * Batched form of `readCloudAgentWidgetApprovalKey`: resolves every waiting
 * permission session in chunked Worker requests of at most 200 sessions (one
 * batched access check and wave-bounded DO reads each) while preserving the
 * input order. A 404 from an older Worker deployment falls back to the
 * per-session endpoint in waves, sharing the batch deadline and credential, so
 * a rolling deploy needs no ordering. Bounded, and throws on any other non-OK
 * answer so the caller can drop only the approval identity; an oversized read
 * keeps the identities of the chunks that succeeded.
 */
export async function readCloudAgentWidgetApprovalKeys(
  input: {
    userId: string;
    organizationId: string | null;
    sessions: readonly CloudAgentWidgetApprovalKeyRequest[];
  },
  signal?: AbortSignal
): Promise<CloudAgentWidgetApproval[]> {
  if (input.sessions.length === 0) return [];
  const budget = createWidgetApprovalBudget(signal);
  try {
    const scope = { userId: input.userId, organizationId: input.organizationId };
    if (input.sessions.length <= WIDGET_APPROVAL_KEYS_BATCH_LIMIT) {
      return await readApprovalKeysChunk(scope, input.sessions, budget, signal);
    }
    const approvals: CloudAgentWidgetApproval[] = [];
    for (
      let offset = 0;
      offset < input.sessions.length;
      offset += WIDGET_APPROVAL_KEYS_BATCH_LIMIT
    ) {
      const chunk = input.sessions.slice(offset, offset + WIDGET_APPROVAL_KEYS_BATCH_LIMIT);
      try {
        approvals.push(...(await readApprovalKeysChunk(scope, chunk, budget, signal)));
      } catch (error) {
        if (budget.signal.aborted) throw error;
        // A failed chunk loses only its own identities; the other chunks keep theirs.
        approvals.push(...chunk.map(noWidgetApproval));
      }
    }
    return approvals;
  } finally {
    budget.dispose();
  }
}
