import * as z from 'zod';
import {
  MCPServerConfigSchema,
  RuntimeAgentInputSchema,
  sandboxAllocationSchema,
  type MCPServerConfig,
  type RuntimeAgentInput,
  type SandboxAllocation,
} from '../cloud-agent';
import {
  CODE_REVIEW_PLATFORMS,
  GATE_THRESHOLDS,
  type CodeReviewPlatform,
  type GateThreshold,
} from './enums';

/**
 * Canonical code-review session input shared by the web producer, the worker
 * request validator, and the Cloud Agent prepare client.
 */
export interface CodeReviewSessionInput {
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
  /** Target branch to fetch alongside a synthetic pull or merge request ref. */
  reviewBaseBranch?: string;
  /** GitHub installation token (for GitHub platform) */
  githubToken?: string;
  /** Generic git token for authentication (for GitLab and other platforms) */
  gitToken?: string;
  /** Git platform type for correct token/env var handling */
  platform?: CodeReviewPlatform;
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

const forbiddenGitBranchCharacters = new Set(['~', '^', ':', '?', '*', '[', '\\', "'"]);

function containsForbiddenGitBranchCharacter(value: string): boolean {
  for (const character of value) {
    const charCode = character.charCodeAt(0);
    if (charCode <= 32 || charCode === 127 || forbiddenGitBranchCharacters.has(character)) {
      return true;
    }
  }

  return false;
}

function isShellSafeGitBranchName(value: string): boolean {
  if (value === '@') return false;
  if (value.startsWith('-') || value.startsWith('/') || value.endsWith('/')) return false;
  if (value.endsWith('.') || value.includes('..') || value.includes('//')) return false;
  if (value.includes('@{') || containsForbiddenGitBranchCharacter(value)) return false;

  return value
    .split('/')
    .every(segment => segment.length > 0 && !segment.startsWith('.') && !segment.endsWith('.lock'));
}

export const branchNameSchema = z
  .string()
  .min(1, 'Branch name cannot be empty')
  .max(255, 'Branch name too long')
  .refine(
    isShellSafeGitBranchName,
    'Branch name must be a valid shell-safe Git branch or review ref'
  );

// A review base is a short branch name for git clone --branch. Invalid hints
// fall back to the ordinary checkout rather than failing an otherwise valid review.
export const optionalReviewBaseBranchSchema = branchNameSchema
  .refine(branch => branch !== 'HEAD' && !branch.startsWith('refs/'))
  .optional()
  .catch(undefined);

export const CodeReviewSessionInputSchema = z.looseObject({
  githubRepo: z.string().optional(),
  gitUrl: z.string().optional(),
  kilocodeOrganizationId: z.string().optional(),
  prompt: z.string(),
  mode: z.literal('code'),
  model: z.string(),
  variant: z.string().optional(),
  upstreamBranch: z.string(),
  reviewBaseBranch: optionalReviewBaseBranchSchema,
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
