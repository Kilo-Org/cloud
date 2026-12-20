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

async function sendWidgetApprovalRequest(
  path: string,
  body: unknown,
  signal: AbortSignal | undefined
): Promise<{ response: Response; readDeadlineAt: number }> {
  const budget = AbortSignal.timeout(WIDGET_APPROVAL_KEY_BUDGET_MS);
  const readDeadlineAt = Date.now() + WIDGET_APPROVAL_KEY_BUDGET_MS;
  const deadline = signal ? AbortSignal.any([budget, signal]) : budget;
  // Acquiring the service credential spends the same budget as the request.
  deadline.throwIfAborted();
  const auth = await untilAborted(
    cloudAgentInternalAuth(
      CLOUD_AGENT_NEXT_API_URL,
      STS_CLOUD_AGENT_NEXT_WIDGET_APPROVAL_KEY_READ,
      true
    ),
    deadline
  );
  deadline.throwIfAborted();
  const response = await fetchWithinBudget(`${CLOUD_AGENT_NEXT_API_URL}${path}`, {
    method: 'POST',
    ...auth,
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: deadline,
  });
  return { response, readDeadlineAt };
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
  const { response, readDeadlineAt } = await sendWidgetApprovalRequest(
    '/internal/widgets/approval-key',
    input,
    signal
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Cloud Agent widget approval key failed: ${response.status}`);
  }
  const parsed = widgetApprovalKeyResponseSchema.parse(
    await readJsonWithinBudget(
      response,
      readDeadlineAt - Date.now(),
      WIDGET_APPROVAL_KEY_BUDGET_MS,
      signal
    )
  );
  return { approvalKey: parsed.approvalKey, command: parsed.command ?? null };
}

/**
 * Batched form of `readCloudAgentWidgetApprovalKey`: resolves every waiting
 * permission session in one Worker request (one batched access check and
 * parallel DO reads) while preserving the input order. A 404 from an older
 * Worker deployment falls back to the per-session endpoint, so a rolling deploy
 * needs no ordering. Bounded, and throws on any other non-OK answer so the
 * caller can drop only the approval identity.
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
  const { response, readDeadlineAt } = await sendWidgetApprovalRequest(
    '/internal/widgets/approval-keys',
    input,
    signal
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 404) {
      return Promise.all(
        input.sessions.map(session =>
          readCloudAgentWidgetApprovalKey(
            {
              userId: input.userId,
              organizationId: input.organizationId,
              kiloSessionId: session.kiloSessionId,
              cloudAgentSessionId: session.cloudAgentSessionId,
            },
            signal
          )
        )
      );
    }
    throw new Error(`Cloud Agent widget approval keys failed: ${response.status}`);
  }
  const parsed = widgetApprovalKeysResponseSchema.parse(
    await readJsonWithinBudget(
      response,
      readDeadlineAt - Date.now(),
      WIDGET_APPROVAL_KEY_BUDGET_MS,
      signal
    )
  );
  if (parsed.approvals.length !== input.sessions.length) {
    throw new Error('Cloud Agent widget approval keys response size mismatch');
  }
  return parsed.approvals.map(approval => ({
    approvalKey: approval.approvalKey,
    command: approval.command ?? null,
  }));
}
