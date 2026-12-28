/**
 * Zod schemas for runtime validation of integration metadata
 */
import * as z from 'zod';
import { PlatformRepositorySchema, type PlatformRepository } from '@kilocode/db/schema-types';
import { PENDING_APPROVAL_STATUS } from './constants';

/**
 * Persisted GitHub/GitLab repository inventory cached on platform integration rows.
 * Unknown keys are stripped so forward-compatible cache fields do not invalidate the row.
 */
export const PlatformRepositoryCacheSchema = z.array(PlatformRepositorySchema).nullable();

const GITLAB_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/;
const GITLAB_USERNAME_MAX_LENGTH = 255;
const GITLAB_PROJECT_PATH_MAX_LENGTH = 1024;

function isValidGitLabPathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment.length <= GITLAB_USERNAME_MAX_LENGTH &&
    segment !== '.' &&
    segment !== '..' &&
    GITLAB_PATH_SEGMENT_PATTERN.test(segment)
  );
}

/**
 * Validates a GitLab account username before it can be persisted or placed in a prompt.
 * GitLab usernames are a single ASCII path segment with no whitespace or delimiters.
 */
export function isValidGitLabUsername(value: unknown): value is string {
  return typeof value === 'string' && isValidGitLabPathSegment(value);
}

/**
 * Validates a GitLab project path (`group/project` or `group/subgroup/project`).
 */
export function isValidGitLabProjectPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > GITLAB_PROJECT_PATH_MAX_LENGTH) return false;
  const segments = value.split('/');
  return segments.length >= 2 && segments.every(isValidGitLabPathSegment);
}

export function parsePlatformRepositoryCache(
  value: unknown,
  onInvalid?: () => void
): PlatformRepository[] {
  const parsed = PlatformRepositoryCacheSchema.safeParse(value ?? null);
  if (!parsed.success) {
    onInvalid?.();
    return [];
  }
  return parsed.data ?? [];
}

/**
 * GitHub requester schema
 */
export const GitHubRequesterSchema = z.object({
  id: z.string(),
  login: z.string(),
});

/** The persisted GitHub requester shape. Its runtime schema is the single declaration. */
export type GitHubRequester = z.infer<typeof GitHubRequesterSchema>;

/**
 * Kilo User requester schema
 */
export const KiloRequesterSchema = z.object({
  kilo_user_id: z.string(),
  kilo_user_email: z.string(),
  kilo_user_name: z.string(),
  requested_at: z.string(),
});

/** The persisted Kilo requester shape. Its runtime schema is the single declaration. */
export type KiloRequester = z.infer<typeof KiloRequesterSchema>;

/**
 * Pending approval metadata schema
 */
export const PendingApprovalMetadataSchema = z.object({
  status: z.enum([PENDING_APPROVAL_STATUS.AWAITING_INSTALLATION]),
  requester: KiloRequesterSchema.optional(),
  github_requester: GitHubRequesterSchema.optional(),
  github_request_id: z.string().optional(),
});

/**
 * The persisted pending-approval metadata shape. Its runtime schema is the
 * single declaration.
 */
export type PendingApprovalMetadata = z.infer<typeof PendingApprovalMetadataSchema>;

/**
 * Completed installation metadata schema
 */
export const CompletedInstallationMetadataSchema = z.object({
  requester: KiloRequesterSchema.optional(),
  github_requester: GitHubRequesterSchema.optional(),
  completed_at: z.string(),
});

/**
 * Full metadata wrapper schema for pending installations
 */
export const PendingInstallationMetadataWrapperSchema = z.object({
  pending_approval: PendingApprovalMetadataSchema,
});

/**
 * Full metadata wrapper schema for completed installations
 */
export const CompletedInstallationMetadataWrapperSchema = z.object({
  completed_installation: CompletedInstallationMetadataSchema,
});
