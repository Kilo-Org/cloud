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
import {
  ServiceFetchTimeoutError,
  fetchWithinBudget,
  readJsonWithinBudget,
  untilAborted,
} from '@/lib/bounded-service-fetch';
import { approvalKeySchema } from '@kilocode/app-shared/approval-key';
import { WIDGET_APPROVAL_KEY_BATCH_LIMIT } from '@cloud-agent-shared/widget-approval-key';
import { SESSION_LIVE_COMMAND_LIMIT } from '@kilocode/session-ingest-contracts';
import * as z from 'zod';

export { WIDGET_APPROVAL_KEY_BATCH_LIMIT };

function cloudAgentNextApiUrl(): string {
  return getEnvVariable('CLOUD_AGENT_NEXT_API_URL') || '';
}

/**
 * Close live Cloud Agent stream sockets for a removed organization member.
 * Best-effort: callers log and continue on failure so member removal never
 * fails because stream close failed.
 */
export async function closeCloudAgentOrgStreams(
  userId: string,
  organizationId: string
): Promise<void> {
  const apiUrl = cloudAgentNextApiUrl();
  const response = await fetch(`${apiUrl}/internal/streams/close`, {
    method: 'POST',
    ...(await cloudAgentInternalAuth(apiUrl, STS_CLOUD_AGENT_NEXT_STREAMS_CLOSE, true)),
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

function throwIfWidgetBudgetExhausted(deadline: AbortSignal, readDeadlineAt: number): void {
  deadline.throwIfAborted();
  if (readDeadlineAt - Date.now() <= 0) {
    throw new ServiceFetchTimeoutError(0, WIDGET_APPROVAL_KEY_BUDGET_MS, 'fetch_headers');
  }
}

async function remainingWidgetBodyBudget(
  response: Response,
  deadline: AbortSignal,
  readDeadlineAt: number
): Promise<number> {
  const remainingBudgetMs = readDeadlineAt - Date.now();
  if (!deadline.aborted && remainingBudgetMs > 0) return remainingBudgetMs;
  await response.body?.cancel().catch(() => undefined);
  deadline.throwIfAborted();
  throw new ServiceFetchTimeoutError(0, WIDGET_APPROVAL_KEY_BUDGET_MS, 'response_body');
}

const widgetApprovalKeyResponseSchema = z.object({
  approvalKey: approvalKeySchema,
  // Absent when an older Worker answers; the session card then shows no command.
  command: z.string().max(SESSION_LIVE_COMMAND_LIMIT).nullable().optional(),
});

const widgetApprovalKeysResponseSchema = z.object({
  approvals: z.array(widgetApprovalKeyResponseSchema),
});

async function createWidgetApprovalReadContext(signal?: AbortSignal) {
  const budget = AbortSignal.timeout(WIDGET_APPROVAL_KEY_BUDGET_MS);
  const readDeadlineAt = Date.now() + WIDGET_APPROVAL_KEY_BUDGET_MS;
  const deadline = signal ? AbortSignal.any([budget, signal]) : budget;
  // Acquiring the service credential spends the same budget as the request.
  deadline.throwIfAborted();
  const apiUrl = cloudAgentNextApiUrl();
  const auth = await untilAborted(
    cloudAgentInternalAuth(apiUrl, STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ, true),
    deadline
  );
  throwIfWidgetBudgetExhausted(deadline, readDeadlineAt);
  return { apiUrl, auth, deadline, readDeadlineAt };
}
type WidgetApprovalReadContext = Awaited<ReturnType<typeof createWidgetApprovalReadContext>>;
async function postWidgetApprovalJson<TSchema extends z.ZodType>(
  context: WidgetApprovalReadContext,
  path: string,
  body: unknown,
  schema: TSchema,
  failureLabel: string,
  signal?: AbortSignal
): Promise<z.infer<TSchema>> {
  const response = await fetchWithinBudget(`${context.apiUrl}${path}`, {
    method: 'POST',
    ...context.auth,
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: context.deadline,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`${failureLabel}: ${response.status}`);
  }
  return schema.parse(
    await readJsonWithinBudget(
      response,
      await remainingWidgetBodyBudget(response, context.deadline, context.readDeadlineAt),
      WIDGET_APPROVAL_KEY_BUDGET_MS,
      signal
    )
  );
}

/** The approval binding and the pending request's command, both null when none waits. */
export type CloudAgentWidgetApproval = { approvalKey: string | null; command: string | null };

/** One owned session whose pending permission identity is requested. */
export type CloudAgentWidgetApprovalTarget = { kiloSessionId: string; cloudAgentSessionId: string };

/**
 * The binding of the oldest pending permission on one owned control-plane
 * session: SHA-256 of `JSON.stringify([kiloSessionId, permissionId])`, computed
 * in the Worker so the raw permission never reaches this process, plus that
 * request's command (one trimmed line, bounded by the shared command limit) for
 * the session card. The Worker re-checks user, organization scope and the Kilo/cloud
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
  const context = await createWidgetApprovalReadContext(signal);
  const parsed = await postWidgetApprovalJson(
    context,
    '/internal/widgets/approval-key',
    input,
    widgetApprovalKeyResponseSchema,
    'Cloud Agent widget approval key failed',
    signal
  );
  return { approvalKey: parsed.approvalKey, command: parsed.command ?? null };
}

/**
 * The batched form of {@link readCloudAgentWidgetApprovalKey}: resolve the
 * approval identities of every owned control-plane session named in one call,
 * preserving input order. An empty input returns immediately without acquiring
 * a credential; inputs above the Worker's batch limit are sent as sequential
 * chunks under the same widget budget. The Worker re-checks user, organization
 * scope and each Kilo/cloud session pairing per entry; the keys grant no
 * authority.
 */
export async function readCloudAgentWidgetApprovalKeys(
  input: {
    userId: string;
    organizationId: string | null;
    sessions: readonly CloudAgentWidgetApprovalTarget[];
  },
  signal?: AbortSignal
): Promise<CloudAgentWidgetApproval[]> {
  if (input.sessions.length === 0) return [];
  const context = await createWidgetApprovalReadContext(signal);
  const approvals: CloudAgentWidgetApproval[] = [];
  for (let offset = 0; offset < input.sessions.length; offset += WIDGET_APPROVAL_KEY_BATCH_LIMIT) {
    throwIfWidgetBudgetExhausted(context.deadline, context.readDeadlineAt);
    const sessions = input.sessions.slice(offset, offset + WIDGET_APPROVAL_KEY_BATCH_LIMIT);
    const parsed = await postWidgetApprovalJson(
      context,
      '/internal/widgets/approval-keys',
      { userId: input.userId, organizationId: input.organizationId, sessions },
      widgetApprovalKeysResponseSchema,
      'Cloud Agent widget approval keys failed',
      signal
    );
    if (parsed.approvals.length !== sessions.length) {
      throw new Error('Cloud Agent widget approval keys response mismatch');
    }
    for (const approval of parsed.approvals) {
      approvals.push({ approvalKey: approval.approvalKey, command: approval.command ?? null });
    }
  }
  return approvals;
}
