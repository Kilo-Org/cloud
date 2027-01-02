import { z } from 'zod';
import {
  controlPlaneGitHubAppTypeSchema,
  type ControlPlaneGitHubAppType,
} from './github-app-type.js';

/**
 * Shared contract for the trusted GitHub code-review publication target.
 *
 * The worker persists the target on the session and exports it into the sandbox
 * environment as JSON. The wrapper reads it to decide whether to install the
 * publication tool, and the MCP server reads it to know the repo, PR, app type,
 * and trusted bot user id. It never carries a credential: the token travels
 * separately as `GH_TOKEN`.
 */
export const GITHUB_REVIEW_TARGET_ENV = 'KILO_GITHUB_REVIEW_TARGET';
/** Trusted-only API base for the local publication harness. Never a profile value. */
export const GITHUB_REVIEW_API_BASE_ENV = 'KILO_GITHUB_REVIEW_API_BASE';
export const GITHUB_REVIEW_MCP_SERVER_NAME = 'code_review';
export const GITHUB_REVIEW_MCP_BINARY = 'github-review-publish-mcp';
/**
 * Per-call MCP timeout written into the local server config. The pinned CLI
 * defaults an MCP tool to 60s and the child aborts at 75s, so 80s keeps the
 * child alive to its own bound while staying inside the 90s wrapper recovery
 * deadline.
 */
export const GITHUB_REVIEW_MCP_TIMEOUT_MS = 80_000;
export const GITHUB_REVIEW_TOOL_NAME = 'publish_review_summary';
export const GITHUB_REVIEW_TOOL_PERMISSION_KEY = 'code_review_publish_review_summary';

// Locally resolvable mirror of the canonical `@kilocode/app-shared/code-review`
// summary marker contract. The isolated wrapper build copies only `src/shared`
// and `wrapper` and does not depend on `@kilocode/app-shared`, so these runtime
// values cannot be imported from a workspace package. A parity test keeps them
// equal to the canonical contract.
export const GITHUB_REVIEW_SUMMARY_MARKER = '<!-- kilo-review -->';
export const GITHUB_REVIEW_SUMMARY_MISSING_MARKER = '<!-- kilo-review-summary-missing -->';
export const GITHUB_REVIEW_PUBLICATION_FAILURE_MARKER = '<!-- kilo-review-publication-failure -->';
export const REVIEW_SUMMARY_HISTORY_ENTRY = '<!-- kilo-review-history-entry -->';
const REVIEW_SUMMARY_HISTORY_START = '<!-- kilo-review-history -->';
const REVIEW_SUMMARY_HISTORY_END = '<!-- /kilo-review-history -->';
const COUNCIL_VERDICT_BLOCK_START = '<!-- kilo-council-verdict:start -->';
const COUNCIL_VERDICT_BLOCK_END = '<!-- kilo-council-verdict:end -->';
const USAGE_FOOTER_MARKER = '<!-- kilo-usage -->';
const REVIEW_GUIDANCE_FOOTER_MARKER = '<!-- kilo-review-guidance -->';

export const REVIEW_SUMMARY_FOOTER_MARKERS = [
  USAGE_FOOTER_MARKER,
  REVIEW_GUIDANCE_FOOTER_MARKER,
] as const;

export const REVIEW_SUMMARY_HISTORY_BLOCK_DELIMITERS = [
  REVIEW_SUMMARY_HISTORY_START,
  REVIEW_SUMMARY_HISTORY_END,
] as const;

export const COUNCIL_VERDICT_BLOCK_DELIMITERS = [
  COUNCIL_VERDICT_BLOCK_START,
  COUNCIL_VERDICT_BLOCK_END,
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a complete previous-review history block. Returns a fresh RegExp so
 * callers never share `lastIndex` state across matches or replacements.
 */
export function createReviewHistoryBlockPattern(): RegExp {
  return new RegExp(
    `${escapeRegExp(REVIEW_SUMMARY_HISTORY_START)}[\\s\\S]*?${escapeRegExp(REVIEW_SUMMARY_HISTORY_END)}`,
    'g'
  );
}

/**
 * Matches a complete Council Review verdict block. Returns a fresh RegExp so
 * callers never share `lastIndex` state across matches or replacements.
 */
export function createCouncilVerdictBlockPattern(): RegExp {
  return new RegExp(
    `${escapeRegExp(COUNCIL_VERDICT_BLOCK_START)}[\\s\\S]*?${escapeRegExp(COUNCIL_VERDICT_BLOCK_END)}`,
    'g'
  );
}

export const githubReviewTargetSchema = z
  .object({
    /** Repository in `owner/repo` form. */
    repo: z
      .string()
      .regex(
        /^[a-zA-Z0-9_.-]{1,100}\/[a-zA-Z0-9_.-]{1,100}$/,
        'Repository must be in owner/repo form'
      )
      .refine(
        value => value.split('/').every(segment => segment !== '.' && segment !== '..'),
        'Repository path segments must not be . or ..'
      ),
    pullRequestNumber: z.number().int().positive(),
    appType: controlPlaneGitHubAppTypeSchema,
    /** Numeric GitHub App bot user id trusted to own the summary comment. */
    botUserId: z.string().min(1).max(256),
  })
  .strict();

export type GitHubReviewAppType = ControlPlaneGitHubAppType;
export type GitHubReviewTarget = z.infer<typeof githubReviewTargetSchema>;

export function serializeGitHubReviewTarget(target: GitHubReviewTarget): string {
  return JSON.stringify(target);
}

export function parseGitHubReviewTarget(raw: string | undefined | null): GitHubReviewTarget | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = githubReviewTargetSchema.safeParse(value);
  return result.success ? result.data : null;
}
