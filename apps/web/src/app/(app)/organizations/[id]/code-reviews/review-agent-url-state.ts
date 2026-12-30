import type { CodeReviewPlatform } from '@kilocode/app-shared/code-review';

export type ReviewAgentPlatform = CodeReviewPlatform;
export type ReviewAgentTab = 'config' | 'jobs' | 'memory' | 'analytics';
export type BitbucketView = 'config' | 'jobs';
export type ReviewAgentUrlState = {
  platform: ReviewAgentPlatform;
  tab: ReviewAgentTab;
  bitbucketView: BitbucketView;
};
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
export function parseReviewAgentUrlState(
  params: Pick<URLSearchParams, 'get'>
): ReviewAgentUrlState {
  const platform = parseReviewAgentPlatform(params.get('platform'));
  const view = params.get('view');
  return {
    platform,
    // Links from getCodeReviewJobsHref use `view=jobs` for every platform, so
    // treat it as the jobs tab on platforms that don't have a nested view.
    tab: parseReviewAgentTab(
      platform,
      params.get('tab') ?? (platform !== 'bitbucket' && view === 'jobs' ? 'jobs' : null)
    ),
    bitbucketView: parseBitbucketView(view),
  };
}
function setDefaultParam(
  params: URLSearchParams,
  key: string,
  value: string,
  defaultValue: string
) {
  if (value === defaultValue) {
    params.delete(key);
  } else {
    params.set(key, value);
  }
}
export function buildReviewAgentSearchParams(
  current: Pick<URLSearchParams, 'get' | 'toString'>,
  state: ReviewAgentUrlState
): URLSearchParams {
  const next = new URLSearchParams(current.toString());
  setDefaultParam(next, 'platform', state.platform, 'github');
  setDefaultParam(next, 'tab', state.tab, 'config');
  if (state.platform === 'bitbucket') {
    setDefaultParam(next, 'view', state.bitbucketView, 'config');
  } else {
    next.delete('view');
  }
  return next;
}
