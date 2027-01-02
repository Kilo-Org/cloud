import type { CodeReviewPlatform } from '@kilocode/app-shared/code-review';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';

export type ReviewAgentPlatform = CodeReviewPlatform;
export type ReviewAgentTab = 'config' | 'jobs' | 'memory' | 'analytics';
export type BitbucketView = 'config' | 'jobs';
export const REVIEW_AGENT_TABS: Record<ReviewAgentPlatform, readonly ReviewAgentTab[]> = {
  github: ['config', 'jobs', 'memory', 'analytics'],
  gitlab: ['config', 'jobs', 'analytics'],
  bitbucket: ['config'],
};

export type ReviewAgentUrlState = {
  platform: ReviewAgentPlatform;
  tab: ReviewAgentTab;
  bitbucketView: BitbucketView;
  returnTo?: string;
};

export type ReviewAgentSearchParamsReader = (name: string) => string | null | undefined;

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

export function parseReviewAgentReturnTo(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  return validateReturnPath(value) ?? undefined;
}

export function parseReviewAgentUrlState(
  getParam: ReviewAgentSearchParamsReader
): ReviewAgentUrlState {
  const platform = parseReviewAgentPlatform(getParam('platform'));
  return {
    platform,
    tab: parseReviewAgentTab(platform, getParam('tab')),
    bitbucketView: parseBitbucketView(getParam('view')),
    returnTo: parseReviewAgentReturnTo(getParam('returnTo')),
  };
}

export function writeReviewAgentUrlState(
  params: URLSearchParams,
  state: ReviewAgentUrlState
): void {
  if (state.platform === 'github') {
    params.delete('platform');
  } else {
    params.set('platform', state.platform);
  }
  if (state.tab === 'config') {
    params.delete('tab');
  } else {
    params.set('tab', state.tab);
  }
  if (state.platform === 'bitbucket' && state.bitbucketView === 'jobs') {
    params.set('view', 'jobs');
  } else {
    params.delete('view');
  }
  if (state.returnTo) {
    params.set('returnTo', state.returnTo);
  } else {
    params.delete('returnTo');
  }
}
