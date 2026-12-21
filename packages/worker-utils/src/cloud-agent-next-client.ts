/**
 * Lightweight, fetch-based client for cloud-agent-next tRPC endpoints.
 *
 * Designed to work in Cloudflare Workers (no Node.js dependencies) so both
 * the code-review orchestrator DO and the Next.js server can share the same
 * typed interface. The Next.js `CloudAgentNextClient` wraps a full tRPC client
 * with Sentry and credit-error handling; this module covers only the raw HTTP
 * transport layer and response parsing.
 */

import {
  CODE_REVIEW_TERMINAL_REASONS,
  type CodeReviewTerminalReason as CloudAgentTerminalReason,
} from '@kilocode/db/schema-types';
import type { CloudAgentWorktreeId } from '@kilocode/session-ingest-contracts';
import type { GateThreshold } from '@kilocode/app-shared/code-review';
import { UNCONFIRMED_SESSION_REGISTRATION_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import { z } from 'zod';
import type { EgressMode } from './egress-allowlist.js';
import {
  sandboxAllocationSchema,
  type SandboxAllocation,
  type SandboxAllocationInput,
} from './sandbox-allocation';
import {
  GetEgressAuditResponseSchema,
  type GetEgressAuditInput,
  type GetEgressAuditResponse,
} from './egress-audit';

export { UNCONFIRMED_SESSION_REGISTRATION_MESSAGE };

export {
  CallbackTextTruncationSchema,
  ExecutionCallbackPayloadSchema,
  ExecutionCallbackStatusSchema,
} from './cloud-agent-execution-callback.js';
export type {
  CallbackTextTruncation,
  ExecutionCallbackPayload,
  ExecutionCallbackStatus,
} from './cloud-agent-execution-callback.js';

const UnconfirmedSessionRegistrationResponseSchema = z.object({
  error: z.object({
    message: z.literal(UNCONFIRMED_SESSION_REGISTRATION_MESSAGE),
    data: z.object({ code: z.literal('SERVICE_UNAVAILABLE') }),
  }),
});

export class UnconfirmedSessionRegistrationError extends Error {
  constructor() {
    super(UNCONFIRMED_SESSION_REGISTRATION_MESSAGE);
    this.name = 'UnconfirmedSessionRegistrationError';
  }
}

export function readUnconfirmedSessionRegistration(
  status: number,
  body: string
): UnconfirmedSessionRegistrationError | undefined {
  if (status !== 503) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return undefined;
  }
  return UnconfirmedSessionRegistrationResponseSchema.safeParse(payload).success
    ? new UnconfirmedSessionRegistrationError()
    : undefined;
}

// ---------------------------------------------------------------------------
// Types — aligned with cloud-agent-next tRPC router contracts
// ---------------------------------------------------------------------------

/**
 * The characters a Cloud Agent model ID may contain. The worker's
 * `modelIdSchema` and the web client's pre-flight check share this rule, so a
 * value one side accepts is never refused by the other.
 */
export const MODEL_ID_PATTERN = /^[a-zA-Z0-9._\-/:~]+$/;
export const MODEL_ID_MAX_LENGTH = 255;
export const MODEL_ID_FORMAT_DESCRIPTION =
  'Model ID can only contain alphanumeric characters, dots, dashes, underscores, slashes, colons, and tildes';

/** Whether a value is a complete model ID: not empty, not too long, allowed characters only. */
export function isValidModelId(model: string): boolean {
  return model.length > 0 && model.length <= MODEL_ID_MAX_LENGTH && MODEL_ID_PATTERN.test(model);
}

export type CallbackTarget = {
  url: string;
  headers?: Record<string, string>;
};

/**
 * One runtime (inline) agent for a single session, aligned with cloud-agent-next's
 * `RuntimeAgentSchema`. Used to pin a distinct model/effort per sub-agent in ONE session
 * (e.g. council specialists). `slug` must not collide with a built-in agent mode; if
 * `config.variant` is set, `config.model` must be set too.
 */
export type RuntimeAgentInput = {
  slug: string;
  name: string;
  config: {
    mode?: 'subagent' | 'primary' | 'all';
    model?: string | null;
    variant?: string;
    prompt?: string;
    description?: string;
  };
};

export type CloudAgentPrepareSessionInput = {
  prompt: string;
  mode: string;
  model: string;
  variant?: string;
  githubRepo?: string;
  githubToken?: string;
  gitUrl?: string;
  gitToken?: string;
  platform?: 'github' | 'gitlab' | 'bitbucket';
  bitbucketWorkspaceUuid?: string;
  bitbucketWorkspaceSlug?: string;
  bitbucketRepositoryUuid?: string;
  bitbucketRepositorySlug?: string;
  bitbucketIntegrationId?: string;
  bitbucketPullRequestId?: number;
  bitbucketExpectedHeadSha?: string;
  githubPullRequestNumber?: number;
  githubExpectedHeadSha?: string;
  githubIntegrationId?: string;
  githubAccessPurpose?: 'workflow' | 'agent';
  gitlabMergeRequestIid?: number;
  kilocodeOrganizationId?: string;
  envVars?: Record<string, string>;
  mcpServers?: Record<string, unknown>;
  upstreamBranch?: string;
  callbackTarget?: CallbackTarget;
  createdOnPlatform?: string;
  gateThreshold?: GateThreshold;
  sandboxAllocation?: SandboxAllocationInput;
  egressMode?: EgressMode;
  egressAllowlist?: string[];
  egressAudit?: boolean;
  runtimeSkills?: Array<{
    name: string;
    rawMarkdown: string;
    files?: Record<string, string>;
  }>;
  // Inline per-session agents. For council runs, one subagent per specialist, each pinned
  // to its own model/effort; cloud-agent-next materializes these into KILO_CONFIG agents.
  runtimeAgents?: RuntimeAgentInput[];
  /** Stable per-user-intent UUID; with `autoInitiate`, dedupes retries in the operation ledger. */
  operationKey?: string;
};

export type CloudAgentPrepareSessionOutput = {
  cloudAgentSessionId: string;
  kiloSessionId: string;
  worktreeId?: CloudAgentWorktreeId;
  /** `true` when the response replays an already-settled create for the same `operationKey`. */
  replayed?: boolean;
};

export type CloudAgentInitiateInput = {
  cloudAgentSessionId: string;
};

export type CloudAgentInitiateOutput = {
  executionId: string;
  status?: string;
};

export type CloudAgentUpdateSessionInput = {
  cloudAgentSessionId: string;
  callbackTarget?: CallbackTarget | null;
  [key: string]: unknown;
};

export type CloudAgentSendMessageInput = {
  cloudAgentSessionId: string;
  prompt: string;
  mode: string;
  model: string;
  variant?: string;
  githubToken?: string;
  gitToken?: string;
};

export type CloudAgentSendMessageOutput = {
  executionId: string;
  status?: string;
};

export type CloudAgentSessionHealthInput = {
  cloudAgentSessionId: string;
};

export type CloudAgentGetEgressAuditInput = GetEgressAuditInput & {
  cloudAgentSessionId: string;
};

export type CloudAgentSandboxStatus = 'healthy' | 'destroyed' | 'unreachable' | 'unknown';

export type CloudAgentSessionExecutionHealth = 'healthy' | 'unknown' | 'stale' | 'none';

export type CloudAgentActiveExecutionStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted';

export type CloudAgentSessionHealthOutput = {
  cloudAgentSessionId: string;
  sandboxId?: string;
  sandboxStatus: CloudAgentSandboxStatus;
  executionHealth: CloudAgentSessionExecutionHealth;
  activeExecutionStatus?: CloudAgentActiveExecutionStatus;
  activeExecutionId?: string;
  /** The compute allocation the session's stored metadata pins, when it has one. */
  sandboxAllocation?: SandboxAllocation;
  /**
   * Code review only: whether the stored allocation is still offered to the
   * owner for review work. Absent from an older Worker; the caller then reuses
   * only the default placement.
   */
  sandboxAllocationAuthorized?: boolean;
};

export type CloudAgentInterruptInput = {
  sessionId: string;
};

export type CloudAgentInterruptOutput = {
  success: boolean;
  message: string;
  processesFound: boolean;
};

/** Shared wire contract for `getAnalysisCreditAdmission`. */
export const analysisCreditAdmissionResultSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('admitted') }),
  z.object({ outcome: z.literal('insufficient_credits'), message: z.string() }),
  z.object({ outcome: z.literal('unavailable'), message: z.string() }),
]);

export type AnalysisCreditAdmissionResult = z.infer<typeof analysisCreditAdmissionResultSchema>;

// ---------------------------------------------------------------------------
// tRPC HTTP helpers
// ---------------------------------------------------------------------------

/**
 * Valid terminal reasons for code review failures.
 *
 * Exported as a runtime array so worker-side consumers can derive their
 * validators from it instead of retyping the literals — see
 * services/code-review-infra/src/types.ts, where a missing value used to be
 * silently coerced to undefined by a `.catch(undefined)` zod enum.
 *
 * Single source of truth is CODE_REVIEW_TERMINAL_REASONS in
 * packages/db/src/schema-types.ts; re-exported here under the worker-side
 * name for orchestrator consumers.
 */
export { CODE_REVIEW_TERMINAL_REASONS as CLOUD_AGENT_TERMINAL_REASONS };
export type { CloudAgentTerminalReason };

export class CloudAgentNextError extends Error {
  readonly procedure: string;
  readonly status: number;
  readonly body: string;

  constructor(procedure: string, status: number, body: string) {
    super(`${procedure} failed (${status}): ${body}`);
    this.name = 'CloudAgentNextError';
    this.procedure = procedure;
    this.status = status;
    this.body = body;
  }
}

export class CloudAgentNextBillingError extends CloudAgentNextError {
  readonly terminalReason = 'billing' satisfies CloudAgentTerminalReason;

  constructor(procedure: string, status: number, body: string) {
    super(procedure, status, body);
    this.name = 'CloudAgentNextBillingError';
  }
}

export const CLOUD_AGENT_NEXT_BILLING_ERROR_PATTERNS = [
  'insufficient credits',
  'paid model',
  'add credits',
  'credits required',
  'credit balance is too low',
  'insufficient funds',
  'payment required',
] as const;

export function isCloudAgentNextBillingErrorBody(body: string): boolean {
  const normalizedBody = body.toLowerCase();

  return CLOUD_AGENT_NEXT_BILLING_ERROR_PATTERNS.some(pattern => normalizedBody.includes(pattern));
}

function isCloudAgentSandboxStatus(value: unknown): value is CloudAgentSandboxStatus {
  return (
    value === 'healthy' || value === 'destroyed' || value === 'unreachable' || value === 'unknown'
  );
}

function isCloudAgentSessionExecutionHealth(
  value: unknown
): value is CloudAgentSessionExecutionHealth {
  return value === 'healthy' || value === 'unknown' || value === 'stale' || value === 'none';
}

function isCloudAgentActiveExecutionStatus(
  value: unknown
): value is CloudAgentActiveExecutionStatus {
  return (
    value === 'pending' ||
    value === 'running' ||
    value === 'completed' ||
    value === 'failed' ||
    value === 'interrupted'
  );
}

type SendRequest = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Parse a tRPC JSON-RPC envelope and return `result.data`, throwing on
 * non-200 responses or unexpected shapes.
 */
async function trpcPost<T>(
  sendRequest: SendRequest,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  procedure: string
): Promise<T> {
  const response = await sendRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    if (response.status === 402 || isCloudAgentNextBillingErrorBody(errorText)) {
      throw new CloudAgentNextBillingError(procedure, response.status, errorText);
    }
    throw new CloudAgentNextError(procedure, response.status, errorText);
  }

  const json = (await response.json()) as Record<string, unknown>;
  const data = (json?.result as Record<string, unknown> | undefined)?.data;
  if (data === undefined) {
    throw new Error(
      `Unexpected ${procedure} response shape: ${JSON.stringify(json).slice(0, 500)}`
    );
  }
  return data as T;
}

// ---------------------------------------------------------------------------
// Client factory
// ---------------------------------------------------------------------------

export type CloudAgentNextFetchClient = {
  prepareSession(
    headers: Record<string, string>,
    input: CloudAgentPrepareSessionInput
  ): Promise<CloudAgentPrepareSessionOutput>;

  initiateFromPreparedSession(
    headers: Record<string, string>,
    input: CloudAgentInitiateInput
  ): Promise<CloudAgentInitiateOutput>;

  updateSession(
    headers: Record<string, string>,
    input: CloudAgentUpdateSessionInput
  ): Promise<void>;

  sendMessageV2(
    headers: Record<string, string>,
    input: CloudAgentSendMessageInput
  ): Promise<CloudAgentSendMessageOutput>;

  getSessionHealth(
    headers: Record<string, string>,
    input: CloudAgentSessionHealthInput
  ): Promise<CloudAgentSessionHealthOutput>;

  getEgressAudit(
    headers: Record<string, string>,
    input: CloudAgentGetEgressAuditInput
  ): Promise<GetEgressAuditResponse>;

  interruptSession(
    headers: Record<string, string>,
    input: CloudAgentInterruptInput
  ): Promise<CloudAgentInterruptOutput>;
};

/**
 * Create a typed, fetch-based client for cloud-agent-next tRPC endpoints.
 *
 * The caller is responsible for assembling the correct headers (Bearer token,
 * internal API key, skip-balance-check, etc.) because different procedures
 * require different auth levels.
 */
export function createCloudAgentNextFetchClient(
  baseUrl: string,
  fetcher?: { fetch(request: Request): Promise<Response> }
): CloudAgentNextFetchClient {
  const trpc = (procedure: string) => `${baseUrl}/trpc/${procedure}`;
  const sendRequest: SendRequest = fetcher
    ? (url, init) => fetcher.fetch(new Request(url, { ...init, redirect: 'manual' }))
    : (url, init) => fetch(url, { ...init, redirect: 'manual' });

  return {
    async prepareSession(headers, input) {
      const data = await trpcPost<Record<string, unknown>>(
        sendRequest,
        trpc('prepareSession'),
        headers,
        input,
        'prepareSession'
      );
      if (typeof data.cloudAgentSessionId !== 'string' || typeof data.kiloSessionId !== 'string') {
        throw new Error(
          `Unexpected prepareSession response shape: ${JSON.stringify(data).slice(0, 500)}`
        );
      }
      return data as unknown as CloudAgentPrepareSessionOutput;
    },

    async initiateFromPreparedSession(headers, input) {
      const data = await trpcPost<Record<string, unknown>>(
        sendRequest,
        trpc('initiateFromKilocodeSessionV2'),
        headers,
        input,
        'initiateFromKilocodeSessionV2'
      );
      if (typeof data.executionId !== 'string') {
        throw new Error(
          `Unexpected initiateFromKilocodeSessionV2 response shape: ${JSON.stringify(data).slice(0, 500)}`
        );
      }
      return data as unknown as CloudAgentInitiateOutput;
    },

    async updateSession(headers, input) {
      await trpcPost<unknown>(sendRequest, trpc('updateSession'), headers, input, 'updateSession');
    },

    async sendMessageV2(headers, input) {
      const data = await trpcPost<Record<string, unknown>>(
        sendRequest,
        trpc('sendMessageV2'),
        headers,
        input,
        'sendMessageV2'
      );
      if (typeof data.executionId !== 'string') {
        throw new Error(
          `Unexpected sendMessageV2 response shape: ${JSON.stringify(data).slice(0, 500)}`
        );
      }
      return data as unknown as CloudAgentSendMessageOutput;
    },

    async getSessionHealth(headers, input) {
      const data = await trpcPost<Record<string, unknown>>(
        sendRequest,
        trpc('getSessionHealth'),
        headers,
        input,
        'getSessionHealth'
      );

      if (
        typeof data.cloudAgentSessionId !== 'string' ||
        !isCloudAgentSandboxStatus(data.sandboxStatus) ||
        !isCloudAgentSessionExecutionHealth(data.executionHealth) ||
        (data.sandboxId !== undefined && typeof data.sandboxId !== 'string') ||
        (data.activeExecutionId !== undefined && typeof data.activeExecutionId !== 'string') ||
        (data.activeExecutionStatus !== undefined &&
          !isCloudAgentActiveExecutionStatus(data.activeExecutionStatus)) ||
        (data.sandboxAllocation !== undefined &&
          !sandboxAllocationSchema.safeParse(data.sandboxAllocation).success) ||
        (data.sandboxAllocationAuthorized !== undefined &&
          typeof data.sandboxAllocationAuthorized !== 'boolean')
      ) {
        throw new Error(
          `Unexpected getSessionHealth response shape: ${JSON.stringify(data).slice(0, 500)}`
        );
      }

      const health: CloudAgentSessionHealthOutput = {
        cloudAgentSessionId: data.cloudAgentSessionId,
        sandboxStatus: data.sandboxStatus,
        executionHealth: data.executionHealth,
      };
      if (data.sandboxId !== undefined) health.sandboxId = data.sandboxId;
      if (data.activeExecutionId !== undefined) health.activeExecutionId = data.activeExecutionId;
      if (data.activeExecutionStatus !== undefined) {
        health.activeExecutionStatus = data.activeExecutionStatus;
      }
      if (data.sandboxAllocation !== undefined) {
        health.sandboxAllocation = sandboxAllocationSchema.parse(data.sandboxAllocation);
      }
      if (data.sandboxAllocationAuthorized !== undefined) {
        health.sandboxAllocationAuthorized = data.sandboxAllocationAuthorized;
      }
      return health;
    },

    async interruptSession(headers, input) {
      return trpcPost<CloudAgentInterruptOutput>(
        sendRequest,
        trpc('interruptSession'),
        headers,
        input,
        'interruptSession'
      );
    },

    async getEgressAudit(headers, input) {
      const url = new URL(trpc('getEgressAudit'));
      url.searchParams.set('input', JSON.stringify(input));
      const response = await sendRequest(url.toString(), { method: 'GET', headers });
      if (!response.ok) {
        throw new CloudAgentNextError('getEgressAudit', response.status, await response.text());
      }
      const envelope: unknown = await response.json();
      if (
        typeof envelope !== 'object' ||
        envelope === null ||
        !('result' in envelope) ||
        typeof envelope.result !== 'object' ||
        envelope.result === null ||
        !('data' in envelope.result)
      ) {
        throw new Error('Unexpected getEgressAudit response shape');
      }
      return GetEgressAuditResponseSchema.parse(envelope.result.data);
    },
  };
}
