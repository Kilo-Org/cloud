import type { TRPCError } from '@trpc/server';

export type AnalysisErrorCode =
  | 'CLONE_FAILED'
  | 'AUTH_FAILED'
  | 'REPO_NOT_FOUND'
  | 'SANDBOX_FAILED'
  | 'FINDING_NOT_ELIGIBLE'
  | 'ANALYSIS_IN_PROGRESS'
  | 'UNKNOWN';

type ClassifiedError = {
  code: AnalysisErrorCode;
  userMessage: string;
};

/** Canonical prefixes of the user-facing messages that may require GitHub reconnection. */
export const GITHUB_AUTH_ERROR_PREFIX = 'GitHub authentication failed';
export const CLONE_FAILED_ERROR_PREFIX = 'Failed to clone the repository';
export const REPO_NOT_FOUND_ERROR_PREFIX = 'Repository not found';

export const CLONE_FAILED_USER_MESSAGE = `${CLONE_FAILED_ERROR_PREFIX}. Please verify it exists and your GitHub integration has access.`;
export const AUTH_FAILED_USER_MESSAGE = `${GITHUB_AUTH_ERROR_PREFIX}. Please reconnect your GitHub integration and try again.`;
export const REPO_NOT_FOUND_USER_MESSAGE = `${REPO_NOT_FOUND_ERROR_PREFIX}. It may have been deleted, renamed, or made private.`;
export const SANDBOX_FAILED_USER_MESSAGE =
  'Sandbox analysis failed to start. Please try again later.';
export const UNKNOWN_USER_MESSAGE = 'An unexpected error occurred. Please try again.';

const CLONE_PATTERNS = [/\bgit\b.*\bclone\b/i, /\bfailed to clone\b/i, /\brepository\b.*\bfrom\b/i];

const AUTH_PATTERNS = [
  /\bauthenticat/i,
  /\bBad credentials\b/i,
  /\bcredentials?\b.*\b(failed|invalid|expired|rejected)\b/i,
  /\b(status|error|returned|HTTP)\s*:?\s*40[13]\b/i,
  /\bpermission\b.*\bdenied\b/i,
];

const NOT_FOUND_PATTERNS = [
  /\brepo(sitory)?\b.*\bnot found\b/i,
  /\bnot found\b.*\brepo(sitory)?\b/i,
  /\b404\b.*\brepo(sitory)?\b/i,
  /\brepo(sitory)?\b.*\b404\b/i,
  /\brepo(sitory)?\b.*\bdoes not exist\b/i,
  /\bno such\b.*\brepository\b/i,
];

const SANDBOX_PATTERNS = [
  /\bConfigInvalidError\b/i,
  /\bFailed to create.*workspace\b/i,
  /\bFailed to create kilo CLI session\b/i,
  /\bprepareSession\b.*\bfailed\b/i,
  /\bFileSystemError\b/i,
];

/**
 * Classify a raw error into a structured code and user-friendly message.
 *
 * Order matters: clone patterns are checked first because a clone failure
 * message often also contains "not found" or auth-related substrings.
 */
export function classifyAnalysisError(error: unknown): ClassifiedError {
  const raw = error instanceof Error ? error.message : String(error);

  if (CLONE_PATTERNS.some(p => p.test(raw))) {
    return {
      code: 'CLONE_FAILED',
      userMessage: CLONE_FAILED_USER_MESSAGE,
    };
  }

  if (AUTH_PATTERNS.some(p => p.test(raw))) {
    return {
      code: 'AUTH_FAILED',
      userMessage: AUTH_FAILED_USER_MESSAGE,
    };
  }

  if (NOT_FOUND_PATTERNS.some(p => p.test(raw))) {
    return {
      code: 'REPO_NOT_FOUND',
      userMessage: REPO_NOT_FOUND_USER_MESSAGE,
    };
  }

  if (SANDBOX_PATTERNS.some(p => p.test(raw))) {
    return {
      code: 'SANDBOX_FAILED',
      userMessage: SANDBOX_FAILED_USER_MESSAGE,
    };
  }

  return {
    code: 'UNKNOWN',
    userMessage: UNKNOWN_USER_MESSAGE,
  };
}

/** User-actionable errors that should not be reported as Sentry exceptions. */
export function isUserActionableError(code: AnalysisErrorCode): boolean {
  switch (code) {
    case 'CLONE_FAILED':
    case 'AUTH_FAILED':
    case 'REPO_NOT_FOUND':
    case 'FINDING_NOT_ELIGIBLE':
    case 'ANALYSIS_IN_PROGRESS':
      return true;
    case 'SANDBOX_FAILED':
    case 'UNKNOWN':
      return false;
  }
}

export function trpcCodeForAnalysisError(code: AnalysisErrorCode | undefined): TRPCError['code'] {
  switch (code) {
    case 'CLONE_FAILED':
      return 'BAD_REQUEST';
    case 'AUTH_FAILED':
      return 'PRECONDITION_FAILED';
    case 'REPO_NOT_FOUND':
      return 'NOT_FOUND';
    case 'FINDING_NOT_ELIGIBLE':
    case 'ANALYSIS_IN_PROGRESS':
      return 'CONFLICT';
    case 'SANDBOX_FAILED':
    case 'UNKNOWN':
    default:
      return 'INTERNAL_SERVER_ERROR';
  }
}
