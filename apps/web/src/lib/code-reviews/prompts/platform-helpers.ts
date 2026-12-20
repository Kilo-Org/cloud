/**
 * Platform Helpers for Code Review Prompt Generation
 *
 * Abstracts platform-specific pull request terminology between GitHub, GitLab,
 * and Bitbucket.
 */

import type { CodeReviewPlatform } from '@/lib/code-reviews/core/schemas';
import { PLATFORM } from '@/lib/integrations/core/constants';

/**
 * Platform-specific configuration for code review prompts
 */
export type PlatformConfig = {
  /** Term for pull request (PR, MR) */
  prTerm: string;
};

/**
 * GitHub platform configuration
 */
const githubConfig: PlatformConfig = {
  prTerm: 'PR',
};

/**
 * GitLab platform configuration
 */
const gitlabConfig: PlatformConfig = {
  prTerm: 'MR',
};

/**
 * Bitbucket platform configuration
 */
const bitbucketConfig: PlatformConfig = {
  prTerm: 'PR',
};

/**
 * Get platform configuration by platform type
 */
export function getPlatformConfig(platform: CodeReviewPlatform): PlatformConfig {
  switch (platform) {
    case 'github':
      return githubConfig;
    case PLATFORM.GITLAB:
      return gitlabConfig;
    case PLATFORM.BITBUCKET:
      return bitbucketConfig;
    default: {
      // Exhaustive check
      const _exhaustive: never = platform;
      throw new Error(`Unknown platform: ${_exhaustive}`);
    }
  }
}
