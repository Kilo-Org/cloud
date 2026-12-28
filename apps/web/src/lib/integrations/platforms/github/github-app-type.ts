import * as z from 'zod';

/**
 * Supported GitHub App types.
 * - 'standard': Full-featured KiloConnect app with read/write permissions
 * - 'lite': Read-only KiloConnect-Lite app
 */
export const GITHUB_APP_TYPES = ['standard', 'lite'] as const;

export type GitHubAppType = (typeof GITHUB_APP_TYPES)[number];

export const GitHubAppTypeSchema = z.enum(GITHUB_APP_TYPES);

export function isGitHubAppType(value: unknown): value is GitHubAppType {
  return GITHUB_APP_TYPES.some(appType => appType === value);
}
