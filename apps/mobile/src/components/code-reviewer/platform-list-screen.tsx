import { CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';
import { type Href } from 'expo-router';
import {
  CirclePlus,
  GitBranch,
  GitMerge,
  GitPullRequest,
  History,
  LineChart,
} from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { ScopeAccessDeniedScreen } from '@/components/organization/scope-access-denied-screen';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { ConfigureRow } from '@/components/ui/configure-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { TabScreenScrollView } from '@/components/tab-screen';
import { i18n } from '@/i18n';
import { PLATFORM_CAPABILITIES, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import {
  bitbucketRowStatus,
  type BitbucketRowStatus,
  classifyBitbucketConnection,
} from '@/lib/code-reviewer-bitbucket';
import { reviewerScopeTitle } from '@/lib/code-reviewer-scope-title';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { useReviewerScopeName } from '@/lib/hooks/use-reviewer-scope-title';
import {
  PERSONAL_SCOPE,
  useBitbucketIntegrationStatus,
  useBitbucketReadiness,
  useGitHubStatus,
  useGitLabStatus,
} from '@/lib/hooks/use-code-reviewer';
import { classifyProviderState } from '@/lib/code-reviewer-status';
import { classifyOrganizationScopeAccess } from '@/lib/organization-scope-access';
import { CODE_REVIEWER_HOME_PATH } from '@/lib/profile-agent-navigation';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { encodeRouteSegment } from '@/lib/route-params';

const PLATFORM_ICONS = {
  github: GitBranch,
  gitlab: GitMerge,
  bitbucket: GitPullRequest,
} satisfies Record<ReviewerPlatform, typeof GitBranch>;

function connectionSubtitle(status: {
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  data?: { connected: boolean };
  error?: unknown;
  refetch: () => void;
}) {
  const state = classifyProviderState({
    isLoading: status.isLoading,
    isError: status.isError,
    isFetching: status.isFetching,
    connected: status.data?.connected,
    hasData: status.data !== undefined,
    refetch: status.refetch,
    errorCode: (status.error as { data?: { code?: string } } | null)?.data?.code,
  });
  // Reserve the subtitle line with a placeholder while loading, including a
  // paused query with no cached data, instead of omitting it or reading as
  // "Not connected" — otherwise the row grows by a line once the real status
  // arrives, popping the layout.
  if (state.status === 'loading') {
    return i18n.t('codeReviewer.platformList.checking');
  }
  // A failed status query with no cached data must not read as "Not connected"
  // — that's a false disconnected signal. Say the state is unavailable;
  // tapping in shows the full error + retry.
  if (state.status === 'error') {
    return i18n.t('codeReviewer.platformList.statusUnavailable');
  }
  return state.status === 'connected' ? i18n.t('common.connected') : i18n.t('common.notConnected');
}

export function PlatformListScreen({ scope }: Readonly<{ scope: string }>) {
  const pushOnce = useSinglePushRoute();
  const { t } = useTranslation();
  const isPersonal = scope === PERSONAL_SCOPE;

  const organizations = useOrganizationsList({ enabled: !isPersonal });
  // This screen observes the memberships itself — its access classification and
  // its Retry read the shared entry — so it resolves the title from the same
  // rule the screens without a list use, over the list it already has, and
  // remembers the name that list delivers for a scope the reader may lose next.
  const knownScopeName = useReviewerScopeName(scope, organizations.data);
  const scopeTitle = reviewerScopeTitle(
    scope,
    organizations.data,
    {
      personal: t('common.personal'),
      organization: t('common.organization'),
    },
    knownScopeName
  );

  const githubStatus = useGitHubStatus(scope);
  const gitlabStatus = useGitLabStatus(scope);
  const bitbucketReadiness = useBitbucketReadiness(scope);
  // A personal scope hides the Bitbucket row (it is org-only), so its status
  // read sends no request there either — and its error cannot deny access.
  const bitbucketStatus = useBitbucketIntegrationStatus(scope, !isPersonal);
  const access = classifyOrganizationScopeAccess({
    isOrganizationScope: !isPersonal,
    errors: [
      githubStatus.error,
      gitlabStatus.error,
      bitbucketReadiness.error,
      bitbucketStatus.error,
    ],
  });

  // Re-resolve membership and every platform status together: a restored
  // membership must land the real rows, and a live installer account must not
  // wait on a serially refreshed status.
  const retryAccess = async () => {
    await Promise.allSettled([
      organizations.refetch(),
      githubStatus.refetch(),
      gitlabStatus.refetch(),
      bitbucketReadiness.refetch(),
      bitbucketStatus.refetch(),
    ]);
  };

  if (access !== 'granted') {
    return (
      <ScopeAccessDeniedScreen
        title={t('common.codeReviewer')}
        subtitle={scopeTitle}
        backFallback={CODE_REVIEWER_HOME_PATH}
        kind={access}
        onRetry={() => void retryAccess()}
        isRetrying={
          organizations.isFetching ||
          githubStatus.isFetching ||
          gitlabStatus.isFetching ||
          bitbucketReadiness.isFetching ||
          bitbucketStatus.isFetching
        }
      />
    );
  }

  const statusFor = (platform: ReviewerPlatform) => {
    if (platform === 'gitlab') {
      return gitlabStatus;
    }
    if (platform === 'bitbucket') {
      return bitbucketReadiness;
    }
    return githubStatus;
  };

  // The Bitbucket row answers from both reads — the readiness alone reports a
  // Bitbucket OAuth connection as "Not connected".
  const rowStatus = bitbucketRowStatus(
    classifyBitbucketConnection({ readiness: bitbucketReadiness, status: bitbucketStatus })
  );
  const ROW_SUBTITLE_BY_STATUS = {
    checking: i18n.t('codeReviewer.platformList.checking'),
    'status-unavailable': i18n.t('codeReviewer.platformList.statusUnavailable'),
    connected: i18n.t('common.connected'),
    'needs-attention': i18n.t('codeReviewer.platformList.needsAttention'),
    'not-connected': i18n.t('common.notConnected'),
  } as const satisfies Record<BitbucketRowStatus, string>;

  const platforms = CODE_REVIEW_PLATFORMS.filter(
    platform => PLATFORM_CAPABILITIES[platform].scopes === 'all' || !isPersonal
  );

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader
        title={t('common.codeReviewer')}
        // The scope is the subtitle under the product name, the one two-line
        // header every Code Reviewer screen paints: a longer organization name
        // tail-truncates inside that line, so the rows never move when it
        // arrives with the membership read.
        subtitle={scopeTitle}
      />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        <Section label={t('codeReviewer.platformList.platforms')}>
          <RowGroup leadingTile>
            {platforms.map(platform => {
              const status = statusFor(platform);
              return (
                <ConfigureRow
                  key={platform}
                  icon={PLATFORM_ICONS[platform]}
                  title={PLATFORM_CAPABILITIES[platform].label}
                  subtitle={
                    platform === 'bitbucket'
                      ? ROW_SUBTITLE_BY_STATUS[rowStatus]
                      : connectionSubtitle(status)
                  }
                  onPress={() => {
                    pushOnce(
                      `/(app)/code-reviewer/${encodeRouteSegment(scope)}/${encodeRouteSegment(platform)}` as Href
                    );
                  }}
                />
              );
            })}
          </RowGroup>
        </Section>

        <Section label={t('codeReviewer.platformList.activity')}>
          <RowGroup leadingTile>
            <ConfigureRow
              icon={History}
              title={t('codeReviewer.reviewList.title')}
              onPress={() => {
                pushOnce(`/(app)/code-reviewer/${encodeRouteSegment(scope)}/reviews` as Href);
              }}
            />
            <ConfigureRow
              icon={CirclePlus}
              title={t('codeReviewer.manualReview.title')}
              onPress={() => {
                pushOnce(`/(app)/code-reviewer/${encodeRouteSegment(scope)}/manual-review` as Href);
              }}
            />
            {/* Review analytics is an organization surface (the dashboard query
                needs an organization id), so a personal scope has no row. */}
            {!isPersonal && (
              <ConfigureRow
                icon={LineChart}
                title={t('codeReviewer.analytics.title')}
                onPress={() => {
                  pushOnce(`/(app)/code-reviewer/${encodeRouteSegment(scope)}/analytics` as Href);
                }}
              />
            )}
          </RowGroup>
        </Section>
      </TabScreenScrollView>
    </View>
  );
}
