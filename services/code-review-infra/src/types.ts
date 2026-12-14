/**
 * Shared types for code review worker
 */

import type { BundleBinding } from '@kilocode/secrets-client';
import type { CodeReviewOrchestrator } from './code-review-orchestrator';
import type { Owner, MCPServerConfig, CloudAgentTerminalReason } from '@kilocode/worker-utils';
import type {
  ReviewAgentSelection,
  ReviewAgentsConfig,
} from '@kilocode/worker-utils/review-agents';
import type { RuntimeAgentInput } from '@kilocode/worker-utils/cloud-agent-next-client';
import type { SandboxAllocation } from '@kilocode/worker-utils/sandbox-allocation';
import type { MintBinding } from '@kilocode/service-token-client';
import { CLOUD_AGENT_TERMINAL_REASONS } from '@kilocode/worker-utils/cloud-agent-next-client';
import type { GateThreshold } from '@kilocode/app-shared/code-review';
import * as z from 'zod';

export type { Owner, MCPServerConfig };
export type { ReviewAgentSelection, ReviewAgentsConfig };

export type CodeReviewStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface SessionInput {
  /** GitHub repo in format "owner/repo" (for GitHub platform) */
  githubRepo?: string;
  /** Full git URL for cloning (for GitLab and other platforms) */
  gitUrl?: string;
  kilocodeOrganizationId?: string;
  prompt: string;
  mode: 'code';
  model: string;
  /** Thinking effort variant name (e.g. "high", "max") — undefined means model default */
  variant?: string;
  upstreamBranch: string;
  /** GitHub installation token (for GitHub platform) */
  githubToken?: string;
  /** GitHub association that must authorize the session (shared associations). */
  githubIntegrationId?: string;
  /** GitHub authorization purpose the session asks for; Cloud Agent work is `agent`. */
  githubAccessPurpose?: 'agent' | 'workflow';
  /** Immutable GitHub repository ID a delegated review is bound to. */
  githubRepositoryId?: number;
  /** Generic git token for authentication (for GitLab and other platforms) */
  gitToken?: string;
  /** Git platform type for correct token/env var handling */
  platform?: 'github' | 'gitlab' | 'bitbucket';
  /** Managed Bitbucket workspace UUID. */
  bitbucketWorkspaceUuid?: string;
  /** Managed Bitbucket workspace slug. */
  bitbucketWorkspaceSlug?: string;
  /** Managed Bitbucket repository UUID. */
  bitbucketRepositoryUuid?: string;
  /** Managed Bitbucket repository slug. */
  bitbucketRepositorySlug?: string;
  /** Kilo Bitbucket platform integration ID. */
  bitbucketIntegrationId?: string;
  /** Bitbucket pull request ID. */
  bitbucketPullRequestId?: number;
  /** Head commit SHA that publication must remain fenced to. */
  bitbucketExpectedHeadSha?: string;
  /** GitHub pull request number the review must publish its summary to. */
  githubPullRequestNumber?: number;
  /** Exact GitHub pull request head commit recorded for the review. */
  githubExpectedHeadSha?: string;
  /** GitHub integration the session must authorize through (delegated reviews). */
  githubIntegrationId?: string;
  githubAccessPurpose?: 'workflow' | 'agent';
  /** GitLab merge request IID the review must publish its summary to. */
  gitlabMergeRequestIid?: number;
  envVars?: Record<string, string>;
  mcpServers?: Record<string, MCPServerConfig>;
  /** Gate threshold — when not 'off', the agent should report gateResult in its callback */
  gateThreshold?: GateThreshold;
  /** Council runs only: inline sub-agents (one per specialist), forwarded to cloud-agent-next. */
  runtimeAgents?: RuntimeAgentInput[];
  /**
   * Organization setting: the Cloud Agent compute allocation this review runs
   * on. Absent keeps the dedicated Kilo review container.
   */
  sandboxAllocation?: SandboxAllocation;
}

export interface CodeReview {
  reviewId: string;
  attemptId?: string;
  authToken: string;
  sessionInput: SessionInput;
  owner: Owner;
  status: CodeReviewStatus;
  sessionId?: string; // Cloud agent session ID (agent_xxx)
  cliSessionId?: string; // CLI session UUID (from session_created event or prepareSession)
  sandboxId?: string;
  errorMessage?: string;
  terminalReason?: CloudAgentTerminalReason;
  startedAt?: string;
  completedAt?: string;
  updatedAt: string;
  /** LLM model used (captured from first api_req_started event) */
  model?: string;
  /** Accumulated input tokens across all LLM calls */
  totalTokensIn?: number;
  /** Accumulated output tokens across all LLM calls */
  totalTokensOut?: number;
  /** Accumulated cost in dollars across all LLM calls */
  totalCost?: number;
  skipBalanceCheck?: boolean; // Skip the cloud agent balance check for a review that does not bill the Kilo balance
  /** Cloud-agent session ID from a previous completed review, for session continuation */
  previousCloudAgentSessionId?: string;
  sandboxRetryAttempted?: boolean;
  /** Provider-reported repository storage size, formatted for log correlation. */
  repositorySize?: string | null;
  /** Forward-shaped review agent selections (only agents[0] consumed today). */
  reviewAgents?: ReviewAgentsConfig;
}

export interface CodeReviewStatusResponse {
  reviewId: string;
  attemptId?: string;
  status: CodeReviewStatus;
  sessionId?: string; // Cloud agent session ID (agent_xxx)
  cliSessionId?: string; // CLI session UUID
  startedAt?: string;
  completedAt?: string;
  /** LLM model used (captured from first api_req_started event) */
  model?: string;
  /** Accumulated input tokens across all LLM calls */
  totalTokensIn?: number;
  /** Accumulated output tokens across all LLM calls */
  totalTokensOut?: number;
  /** Accumulated cost in dollars across all LLM calls */
  totalCost?: number;
  errorMessage?: string;
  terminalReason?: CloudAgentTerminalReason;
}

export type CodeReviewStatusResult = CodeReviewStatusResponse | null;

// Derived from the single runtime list in worker-utils rather than retyped.
// This schema ends in `.catch(undefined)`, so any reason missing from it is
// silently dropped — which previously meant a new terminal reason would be
// coerced to undefined here and lost from the Durable Object's in-memory state
// (setLocalTerminalStateFromDB only assigns when the value is defined), even
// though the DB row recorded it correctly.
const InternalStatusTerminalReasonSchema = z
  .enum(CLOUD_AGENT_TERMINAL_REASONS)
  .nullable()
  .optional()
  .catch(undefined);

export const InternalStatusResponseSchema = z.object({
  success: z.boolean().optional(),
  message: z.string().optional(),
  currentStatus: z.enum(['completed', 'failed', 'cancelled']).optional(),
  terminalReason: InternalStatusTerminalReasonSchema,
  error: z.string().optional(),
});

export type InternalStatusResponse = z.infer<typeof InternalStatusResponseSchema>;

export interface CodeReviewRequest {
  reviewId: string;
  attemptId?: string;
  authToken: string;
  sessionInput: SessionInput;
  owner: Owner;
  skipBalanceCheck?: boolean;
  /** Cloud-agent session ID from a previous completed review, for session continuation */
  previousCloudAgentSessionId?: string;
  /** Provider-reported repository storage size, formatted for log correlation. */
  repositorySize?: string | null;
  /** Forward-shaped review agent selections (only agents[0] consumed today). */
  reviewAgents?: ReviewAgentsConfig;
}

export interface CodeReviewResponse {
  reviewId: string;
  attemptId?: string;
  status: CodeReviewStatus;
}

/**
 * Environment bindings for the worker
 */
export interface Env {
  // Durable Object bindings
  CODE_REVIEW_ORCHESTRATOR: DurableObjectNamespace<CodeReviewOrchestrator>;

  // Environment variables
  API_URL: string;
  /** `production` pins the caller credential and the secret source; unset outside production. */
  ENVIRONMENT?: string;
  CLOUD_AGENT_NEXT_URL: string;

  // Runtime secrets, read only through `src/secrets.ts`: production always reads STS, and
  // `SECRETS_SOURCE` names the source outside production. They are optional so a direct
  // `this.env.<secret>` read fails type-checking instead of silently skipping the flag.
  INTERNAL_API_SECRET?: string;
  CALLBACK_TOKEN_SECRET?: string;
  SECRETS_SOURCE?: string;
  /**
   * STS `SecretsBroker`, `props.caller` `kilo-code-review-worker`: one binding serves both entry
   * points, the bundle read (`BundleBinding`) and the status-write token mint (`MintBinding`).
   */
  STS_BROKER_CALLER_HMAC_KEY?: string;
  STS?: BundleBinding & MintBinding;
  /** The STS environment whose tokens the review routes accept. */
  STS_ENVIRONMENT?: string;

  // Optional Sentry
  SENTRY_DSN?: string;
}
