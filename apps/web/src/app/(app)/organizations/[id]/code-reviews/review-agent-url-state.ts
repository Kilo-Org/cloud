import type { CodeReviewPlatform } from '@kilocode/app-shared/code-review';

export type ReviewAgentPlatform = CodeReviewPlatform;
export type ReviewAgentTab = 'config' | 'jobs' | 'memory' | 'analytics';
export type BitbucketView = 'config' | 'jobs';
export const REVIEW_AGENT_TABS: Record<ReviewAgentPlatform, readonly ReviewAgentTab[]> = {
  github: ['config', 'jobs', 'memory', 'analytics'],
  gitlab: ['config', 'jobs', 'analytics'],
  bitbucket: ['config'],
};
export function parseReviewAgentPlatform(value: string | null | undefined): ReviewAgentPlatform {
  return value === 'gitlab' || value === 'bitbucket' ? value : 'github';
}
export function parseReviewAgentTab(
  platform: ReviewAgentPlatform,
  value: string | null | undefined
): ReviewAgentTab {
  const validTabs = REVIEW_AGENT_TABS[platform];
  return value && validTabs.includes(value as ReviewAgentTab)
    ? (value as ReviewAgentTab)
    : 'config';
}
export function parseBitbucketView(value: string | null | undefined): BitbucketView {
  return value === 'jobs' ? 'jobs' : 'config';
}
