import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import { isLocalCodeReviewDevelopmentEnabled } from '@kilocode/web-shared/lib/config.server';
import { ReviewAgentPageClient } from './ReviewAgentPageClient';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';

const GITHUB_TABS = ['config', 'jobs', 'memory', 'analytics'] as const;
const GITLAB_TABS = ['config', 'jobs', 'analytics'] as const;
const BITBUCKET_TABS = ['config'] as const;

type ReviewAgentTab = (typeof GITHUB_TABS)[number];

type ReviewAgentPageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    success?: string;
    error?: string;
    platform?: string;
    tab?: string;
    returnTo?: string;
    view?: string;
  }>;
};

function parseInitialTab(
  platform: 'github' | 'gitlab' | 'bitbucket',
  tab: string | undefined
): ReviewAgentTab {
  const validTabs: readonly string[] =
    platform === 'gitlab' ? GITLAB_TABS : platform === 'bitbucket' ? BITBUCKET_TABS : GITHUB_TABS;
  return tab && validTabs.includes(tab) ? (tab as ReviewAgentTab) : 'config';
}

export default async function ReviewAgentPage({ params, searchParams }: ReviewAgentPageProps) {
  const search = await searchParams;
  const localCodeReviewDevelopmentEnabled = isLocalCodeReviewDevelopmentEnabled();
  const returnTo = search.returnTo ? validateReturnPath(search.returnTo) : null;
  const platform =
    search.platform === 'gitlab' || search.platform === 'bitbucket' ? search.platform : 'github';
  const bitbucketView = search.view === 'jobs' ? 'jobs' : 'config';
  const initialTab = parseInitialTab(platform, search.tab);

  return (
    <OrganizationByPageLayout
      params={params}
      render={({ organization, role }) => (
        <ReviewAgentPageClient
          organizationId={organization.id}
          canManageGitLab={canManageOrganizationBilling(role)}
          organizationName={organization.name}
          successMessage={search.success}
          errorMessage={search.error}
          initialPlatform={platform}
          initialTab={initialTab}
          localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
          returnTo={returnTo ?? undefined}
          initialBitbucketView={bitbucketView}
        />
      )}
    />
  );
}
