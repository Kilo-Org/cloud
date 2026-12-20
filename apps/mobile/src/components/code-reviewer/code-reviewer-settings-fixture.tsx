/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture responses and errors never ship. */
import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { MutationCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { RepositorySkipBranches } from '@/components/code-reviewer/repository-skip-branches';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { SkipBranchesScreen } from '@/components/code-reviewer/skip-branches-screen';
import { TabScreenScrollView } from '@/components/tab-screen';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Bot, GitBranch, GitPullRequest } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { setRepositoryExcludedBranches } from '@/lib/code-reviewer-skip-branches';
import { TRPCProvider } from '@/lib/trpc';

type SkipBranchesFixtureState =
  | 'skip-branches-happy'
  | 'skip-branches-empty'
  | 'skip-branches-loading'
  | 'skip-branches-error';

function isSkipBranchesFixtureState(state: string | undefined): state is SkipBranchesFixtureState {
  return (
    state === 'skip-branches-happy' ||
    state === 'skip-branches-empty' ||
    state === 'skip-branches-loading' ||
    state === 'skip-branches-error'
  );
}

function fixtureResponse(data: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function skipBranchesConfig(excludedBaseBranches: string[]) {
  return {
    isEnabled: true,
    reviewStyle: 'balanced',
    focusAreas: [],
    customInstructions: null,
    modelSlug: 'kilo-auto/efficient',
    thinkingEffort: null,
    gateThreshold: 'off',
    repositorySelectionMode: 'all',
    selectedRepositoryIds: [101],
    manuallyAddedRepositories: [],
    repositoryModelOverrides: [],
    excludedBaseBranches,
    repositoryExcludedBaseBranches: [],
    council: null,
    councilEnabledRepositoryIds: [],
    disableReviewMd: false,
    reviewGuidelineSourceRepositories: [],
    skipBotPullRequests: true,
    autoResolveFixedThreads: true,
    reviewMemoryEnabled: false,
    sandboxAllocation: null,
    actionRequired: null,
  };
}

function createSkipBranchesFixtureClient(state: SkipBranchesFixtureState) {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://code-reviewer-settings-fixture.invalid/api/trpc',
        fetch: async (input, init) => {
          await Promise.resolve();
          if (init?.method !== 'GET') {
            throw new Error('Code Reviewer settings fixture does not allow writes');
          }
          const url = input instanceof Request ? input.url : input.toString();
          if (url.includes('/personalReviewAgent.getReviewConfig')) {
            if (state === 'skip-branches-loading') {
              return new Promise<Response>(() => undefined);
            }
            if (state === 'skip-branches-error') {
              throw new Error('Read failed');
            }
            return fixtureResponse(
              skipBranchesConfig(state === 'skip-branches-empty' ? [] : ['develop', 'release'])
            );
          }
          throw new Error('Read not provided by the Code Reviewer settings fixture');
        },
      }),
    ],
  });
}

function SkipBranchesFixture({ state }: Readonly<{ state: SkipBranchesFixtureState }>) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
        mutationCache: new MutationCache({
          onMutate: () => {
            throw new Error('Code Reviewer settings fixture does not allow writes');
          },
        }),
      })
  );
  const [client] = useState(() => createSkipBranchesFixtureClient(state));
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={client} queryClient={queryClient}>
        <SkipBranchesScreen scope="personal" platform="github" />
      </TRPCProvider>
    </QueryClientProvider>
  );
}

function OverviewFixture() {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('common.github')} subtitle={t('common.personal')} />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        <RowGroup leadingTile>
          <ConfigureRow
            icon={GitBranch}
            title={t('codeReviewer.skipBranches.title')}
            subtitle={t('codeReviewer.overview.set')}
            onPress={() => undefined}
          />
        </RowGroup>
        <RowGroup leadingTile>
          <PreferenceRow
            icon={GitPullRequest}
            title={t('codeReviewer.autoResolveFixedThreads.title')}
            subtitle={t('codeReviewer.autoResolveFixedThreads.subtitle')}
            value
            disabled={false}
            onValueChange={() => undefined}
          />
          <PreferenceRow
            icon={Bot}
            title={t('codeReviewer.skipBotPullRequests.title')}
            value
            disabled={false}
            onValueChange={() => undefined}
          />
        </RowGroup>
      </TabScreenScrollView>
    </View>
  );
}

function RepoSettingsFixture() {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<RepositoryExcludedBaseBranchesInput[]>([
    { repositoryId: 101, repoFullName: 'acme/api', branches: ['develop'] },
  ]);
  const repositories = [
    { id: 101, fullName: 'acme/api' },
    { id: 102, fullName: 'acme/web' },
  ];
  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('common.repositories')} subtitle={t('common.personal')} />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        <RepositorySkipBranches
          repositories={repositories}
          entries={entries}
          disabled={false}
          initialOpenRepositoryId={101}
          onSet={(repository, branches) => {
            setEntries(current =>
              setRepositoryExcludedBranches(
                current,
                { repositoryId: repository.id, repoFullName: repository.fullName },
                branches
              )
            );
          }}
        />
      </TabScreenScrollView>
    </View>
  );
}

export function CodeReviewerSettingsFixture({ state }: Readonly<{ state: string | undefined }>) {
  if (state === 'repo-skip-branches') {
    return <RepoSettingsFixture />;
  }
  if (state === 'overview') {
    return <OverviewFixture />;
  }
  if (isSkipBranchesFixtureState(state)) {
    return <SkipBranchesFixture state={state} />;
  }
  return <OverviewFixture />;
}
