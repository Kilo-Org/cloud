/**
 * Canonical code-review session input wire contract.
 *
 * Shared by the web producer, the code-review worker's request schema and
 * orchestrator, and the cloud-agent-next fetch client so the field set,
 * runtime-agent/MCP shapes, and Bitbucket identity rules cannot drift.
 */

import {
  CODE_REVIEW_PLATFORMS,
  GATE_THRESHOLDS,
  type GateThreshold,
} from '@kilocode/app-shared/code-review';
import * as z from 'zod';
import { sandboxAllocationSchema, type SandboxAllocation } from './sandbox-allocation';
import type { MCPServerConfig } from './types';

export type { MCPServerConfig };

export const MCPServerConfigSchema = z.looseObject({
  type: z.string(),
  url: z.string(),
  headers: z.record(z.string(), z.string()),
  timeout: z.number(),
});

export const RuntimeAgentInputSchema = z.looseObject({
  slug: z.string(),
  name: z.string(),
  config: z.looseObject({
    mode: z.enum(['subagent', 'primary', 'all']).optional(),
    model: z.string().nullable().optional(),
    variant: z.string().optional(),
    prompt: z.string().optional(),
    description: z.string().optional(),
  }),
});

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

export const SessionInputSchema = z.looseObject({
  githubRepo: z.string().optional(),
  gitUrl: z.string().optional(),
  kilocodeOrganizationId: z.string().optional(),
  prompt: z.string(),
  mode: z.literal('code'),
  model: z.string(),
  variant: z.string().optional(),
  upstreamBranch: z.string(),
  githubToken: z.string().optional(),
  gitToken: z.string().optional(),
  platform: z.enum(CODE_REVIEW_PLATFORMS).optional(),
  bitbucketWorkspaceUuid: z.string().optional(),
  bitbucketWorkspaceSlug: z.string().optional(),
  bitbucketRepositoryUuid: z.string().optional(),
  bitbucketRepositorySlug: z.string().optional(),
  bitbucketIntegrationId: z.string().optional(),
  bitbucketPullRequestId: z.number().optional(),
  bitbucketExpectedHeadSha: z.string().optional(),
  githubPullRequestNumber: z.number().optional(),
  githubExpectedHeadSha: z.string().optional(),
  githubIntegrationId: z.string().optional(),
  githubAccessPurpose: z.enum(['workflow', 'agent']).optional(),
  gitlabMergeRequestIid: z.number().optional(),
  envVars: z.record(z.string(), z.string()).optional(),
  mcpServers: z.record(z.string(), MCPServerConfigSchema).optional(),
  gateThreshold: z.enum(GATE_THRESHOLDS).optional(),
  runtimeAgents: z.array(RuntimeAgentInputSchema).optional(),
  sandboxAllocation: sandboxAllocationSchema.optional(),
});

export const BitbucketUuidSchema = z.string().uuid();
export const BitbucketWorkspaceSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/);
export const BitbucketRepositorySlugSchema = z.string().regex(/^[A-Za-z0-9_.-]+$/);
export const BitbucketHeadShaSchema = z.string().regex(/^[0-9a-f]{40}$/);

export type BitbucketCloudReviewSessionInput = SessionInput &
  Required<
    Pick<
      SessionInput,
      | 'gitUrl'
      | 'kilocodeOrganizationId'
      | 'bitbucketWorkspaceUuid'
      | 'bitbucketWorkspaceSlug'
      | 'bitbucketRepositoryUuid'
      | 'bitbucketRepositorySlug'
      | 'bitbucketIntegrationId'
      | 'bitbucketPullRequestId'
      | 'bitbucketExpectedHeadSha'
    >
  > & { platform: 'bitbucket' };

/**
 * Whether a session input carries complete, organization-owned Bitbucket review
 * identity (valid UUIDs, slugs, pull request ID, and expected head SHA).
 */
export function isBitbucketCloudReviewSessionInput(
  sessionInput: SessionInput
): sessionInput is BitbucketCloudReviewSessionInput {
  return (
    sessionInput.platform === 'bitbucket' &&
    typeof sessionInput.gitUrl === 'string' &&
    sessionInput.gitUrl.trim().length > 0 &&
    BitbucketUuidSchema.safeParse(sessionInput.kilocodeOrganizationId).success &&
    BitbucketUuidSchema.safeParse(sessionInput.bitbucketWorkspaceUuid).success &&
    BitbucketWorkspaceSlugSchema.safeParse(sessionInput.bitbucketWorkspaceSlug).success &&
    BitbucketUuidSchema.safeParse(sessionInput.bitbucketRepositoryUuid).success &&
    BitbucketRepositorySlugSchema.safeParse(sessionInput.bitbucketRepositorySlug).success &&
    BitbucketUuidSchema.safeParse(sessionInput.bitbucketIntegrationId).success &&
    typeof sessionInput.bitbucketPullRequestId === 'number' &&
    Number.isSafeInteger(sessionInput.bitbucketPullRequestId) &&
    sessionInput.bitbucketPullRequestId > 0 &&
    BitbucketHeadShaSchema.safeParse(sessionInput.bitbucketExpectedHeadSha).success
  );
}
