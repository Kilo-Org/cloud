import type { GitHubAppType } from '@kilocode/worker-utils/github-authorization';
import { z } from 'zod';

// Locally resolvable mirror of the canonical GitHub App type contract. The
// isolated wrapper build cannot resolve `@kilocode/worker-utils` values, so only
// the type is imported here; a parity test keeps the value set aligned.
export const CONTROL_PLANE_GITHUB_APP_TYPES = [
  'standard',
  'lite',
] as const satisfies readonly GitHubAppType[];
export type ControlPlaneGitHubAppType = (typeof CONTROL_PLANE_GITHUB_APP_TYPES)[number];
export const controlPlaneGitHubAppTypeSchema = z.enum(CONTROL_PLANE_GITHUB_APP_TYPES);
