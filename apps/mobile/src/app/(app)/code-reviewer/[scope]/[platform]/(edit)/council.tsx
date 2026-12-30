import {
  COUNCIL_AGGREGATION_STRATEGIES,
  COUNCIL_MIN_SPECIALISTS,
} from '@kilocode/app-shared/code-review';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { type Href } from 'expo-router';
import { useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { CouncilLabelsSection } from '@/components/code-reviewer/council-labels-section';
import { CouncilRefusalScreen } from '@/components/code-reviewer/council-refusal-screen';
import { CouncilSpecialistsSection } from '@/components/code-reviewer/council-specialists-section';
import { ReviewerErrorScreen } from '@/components/code-reviewer/reviewer-error-screen';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Users } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { TAB_SCREEN_TRAILING_GAP, useTabScreenFrame } from '@/components/tab-screen';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { PLATFORM_CAPABILITIES, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import {
  councilSurface,
  defaultCouncilConfig,
  STRATEGY_DESCRIPTION_KEYS,
  STRATEGY_LABEL_KEYS,
} from '@/lib/code-reviewer-council';
import { formatNumber } from '@/lib/format';
import {
  isPersonal,
  useGitHubRepositories,
  useGitLabRepositories,
  useReviewConfig,
} from '@/lib/hooks/use-code-reviewer';
import { useCouncilConfigSave } from '@/lib/hooks/use-council-config-save';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { enabledSpecialistCount, useCouncilGate } from '@/lib/hooks/use-reviewer-council';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';
import { useReviewerScopeTitle } from '@/lib/hooks/use-reviewer-scope-title';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useFlashListKeyboardReveal } from '@/lib/use-flash-list-keyboard-reveal';
import { cn } from '@/lib/utils';

const EMPTY_REPOSITORY_IDS: (number | string)[] = [];

const LIST_STYLE = { flex: 1 } satisfies ViewStyle;

type SelectedRepository = { id: number | string; fullName: string };

export default function CouncilRoute() {
  const params = useReviewerRouteParams();
  if (!params) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <CouncilScreen scope={params.scope} platform={params.platform} />;
}

function CouncilScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const { t } = useTranslation();
  const scopeTitle = useReviewerScopeTitle(scope);
  const { frameStyle, keyboardOcclusion, measureFrame } = useTabScreenFrame();
  const listRef = useRef<FlashListRef<SelectedRepository>>(null);
  // The list replaces TabScreenScrollView, so it owns the focused-field reveal
  // that a keyboard transition or a frame resize (rotation) used to run.
  const { onLayout: onFrameLayout, onScroll: onListScroll } = useFlashListKeyboardReveal(
    listRef,
    keyboardOcclusion,
    measureFrame
  );
  // The same gate as the web page: an entitled organization behind the rollout
  // flag. A personal scope, an unentitled org, or a build older than the flag
  // never reaches the rows below. Bitbucket has no council on either client.
  const gate = useCouncilGate(scope);
  const capabilities = PLATFORM_CAPABILITIES[platform];
  // The personal refusal's action branches on what the account already has:
  // memberships let it switch to the organization that may unlock council, no
  // membership makes creating one the only step. Only the personal scope reads
  // it: the reviewer permission hook already runs this same read for an
  // organization scope, so that path stays cache-served. It must sit above the
  // early return below, with every other hook of this screen.
  const orgs = useOrganizationsList({ enabled: isPersonal(scope) });
  let membershipState: 'none' | 'some' | 'unsettled' = 'unsettled';
  if (orgs.data !== undefined) {
    membershipState = orgs.data.length > 0 ? 'some' : 'none';
  }
  const surface = councilSurface({
    pending: gate.pending,
    allowed: gate.allowed,
    platformSupportsCouncil: capabilities.council,
  });
  // Start the editor's reads alongside the entitlement check whenever the route
  // could still become the editor: a supported platform, an organization scope,
  // and a gate that is either pending or allowed. Unsupported platforms,
  // personal scopes, and settled refusals still issue no reads.
  const queriesEnabled =
    capabilities.council && !isPersonal(scope) && (gate.pending || gate.allowed);
  const config = useReviewConfig(scope, platform, { enabled: queriesEnabled });
  const configBody = useQueryBodyState(config, { restartable: queriesEnabled });
  const councilSave = useCouncilConfigSave(scope, platform);
  const githubRepos = useGitHubRepositories(scope, queriesEnabled && platform === 'github');
  const gitlabRepos = useGitLabRepositories(scope, queriesEnabled && platform === 'gitlab');
  const stored = config.data?.council ?? null;
  // The switch reads the stored state: an organization that never saved a
  // council has none switched on, so a first visit starts from the default
  // draft with the council off rather than from an implicit "on".
  const council = stored ?? defaultCouncilConfig();
  const selectedIds = config.data?.selectedRepositoryIds ?? EMPTY_REPOSITORY_IDS;
  const councilRepoIds = config.data?.councilEnabledRepositoryIds ?? EMPTY_REPOSITORY_IDS;
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const councilRepoIdSet = useMemo(() => new Set(councilRepoIds), [councilRepoIds]);
  const githubRows = githubRepos.data?.repositories;
  const gitlabRows = gitlabRepos.data?.repositories;
  // Both scopes' repository reads carry the same `repositories` list; only the
  // id/name pair is needed here. Filtering before mapping skips allocating the
  // unselected rows, and the memo keeps the projection stable across renders
  // that do not touch the list or the selection.
  const selectedRepositories = useMemo<SelectedRepository[]>(() => {
    const rows = (platform === 'github' ? githubRows : gitlabRows) ?? [];
    return rows
      .filter(repository => selectedIdSet.has(repository.id))
      .map(repository => ({ id: repository.id, fullName: repository.fullName }));
  }, [githubRows, gitlabRows, platform, selectedIdSet]);
  const specialists = enabledSpecialistCount(council);
  const belowMinimum = specialists < COUNCIL_MIN_SPECIALISTS;
  const savedLabels = (config.data?.council?.required_labels ?? []).join(', ');
  const disabled = configBody.body.status !== 'ready';
  const councilOn = council.enabled && !belowMinimum;
  const writeCouncil = councilSave.writeCouncil;
  const setRepositoryEnabled = councilSave.setRepositoryEnabled;
  // The list memoizes its cells, so the state a row draws has to travel through
  // `extraData` as well as `renderItem`: a toggled repository and a disabled
  // council then repaint the visible rows with the state they now hold.
  const rowExtraData = useMemo(
    () => ({ councilRepoIdSet, disabled, councilOn }),
    [councilRepoIdSet, disabled, councilOn]
  );
  const renderRepository = useCallback(
    ({ item, index }: { item: SelectedRepository | undefined; index: number }) => {
      // FlashList can ask for an index past the end of a shorter rows array
      // React discarded with a deferred render; the row is then undefined.
      if (!item) {
        return null;
      }
      const selected = councilRepoIdSet.has(item.id);
      return (
        <View className="px-4">
          <RowGroupItem
            position={rowGroupPosition({
              first: index === 0,
              last: index === selectedRepositories.length - 1,
            })}
          >
            <ChoiceRow
              multi
              label={item.fullName}
              selected={selected}
              disabled={disabled || !councilOn}
              onPress={() => {
                setRepositoryEnabled(item.id, !selected);
              }}
            />
          </RowGroupItem>
        </View>
      );
    },
    [councilOn, councilRepoIdSet, disabled, selectedRepositories.length, setRepositoryEnabled]
  );

  if (surface !== 'editor') {
    // An in-flight entitlement read keeps the surface blank rather than telling
    // an entitled organization that council is unavailable while it resolves.
    // A settled refusal names the reason the reader can act on: a personal
    // account never carries council, an organization's plan can lack it, a
    // plan check can have failed (the surface offers the retry), and Bitbucket
    // has no council on either client. The personal scope offers the one step
    // that changes the answer: creating the organization.
    const refusalReason = gate.refusalReason ?? 'flagUnavailable';
    return (
      <View className="flex-1 bg-background">
        <ReviewerHeader title={t('codeReviewer.council.title')} subtitle={scopeTitle} />
        {surface === 'unavailable' ? (
          <CouncilRefusalScreen
            scope={scope}
            platformSupportsCouncil={capabilities.council}
            refusalReason={refusalReason}
            membershipState={membershipState}
            retryEntitlement={gate.retryEntitlement}
            entitlementFetching={gate.entitlementFetching}
          />
        ) : (
          <View className={SCREEN_BODY_CLASS}>
            <RowGroup leadingTile>
              <RowSkeleton tile subtitle />
              <RowSkeleton tile subtitle />
            </RowGroup>
          </View>
        )}
      </View>
    );
  }

  const failure = queryBodyFailure(configBody, config.isFetching);
  if (failure) {
    return (
      <ReviewerErrorScreen
        title={t('codeReviewer.council.title')}
        subtitle={scopeTitle}
        variant={failure.variant}
        onRetry={() => {
          failure.onRetry();
        }}
        isRetrying={failure.isRetrying}
      />
    );
  }

  // The editor body is one virtualized list: the repository opt-in rows are the
  // data, and the sections around them ride the header and footer so a large
  // repository snapshot mounts only the rows on screen. The card grouping and
  // the 21pt section breaks stay in the header/footer and cell gutters.
  const listHeader = (
    <View className={cn('gap-6 px-4 pt-3', selectedRepositories.length > 0 && 'pb-3')}>
      <Section>
        <RowGroup leadingTile>
          <PreferenceRow
            icon={Users}
            title={t('codeReviewer.council.title')}
            subtitle={t('codeReviewer.council.subtitle')}
            value={council.enabled}
            disabled={disabled || (belowMinimum && !council.enabled)}
            onValueChange={value => {
              councilSave.setCouncilEnabled(value);
            }}
          />
        </RowGroup>
        {belowMinimum ? (
          <AccessibleStatus
            message={t('codeReviewer.council.minSpecialists', {
              minimum: formatNumber(COUNCIL_MIN_SPECIALISTS, i18n.language),
              selected: formatNumber(specialists, i18n.language),
            })}
            tone="status"
            className="text-xs"
          />
        ) : null}
      </Section>

      <Section label={t('common.repositories')}>
        {selectedRepositories.length === 0 ? (
          <Text variant="muted" className="text-xs">
            {t('codeReviewer.council.noRepositories')}
          </Text>
        ) : null}
      </Section>
    </View>
  );

  const listFooter = (
    <View className="gap-6 px-4 pt-6">
      <CouncilSpecialistsSection council={council} disabled={disabled} onWrite={writeCouncil} />

      <Section label={t('codeReviewer.reviewDetail.decision')}>
        <RadioGroup label={t('codeReviewer.reviewDetail.decision')}>
          <RowGroup>
            {COUNCIL_AGGREGATION_STRATEGIES.map(strategy => (
              <ChoiceRow
                key={strategy}
                label={t(STRATEGY_LABEL_KEYS[strategy])}
                description={t(STRATEGY_DESCRIPTION_KEYS[strategy])}
                selected={council.aggregation_strategy === strategy}
                disabled={disabled}
                onPress={() => {
                  writeCouncil({ ...council, aggregation_strategy: strategy });
                }}
              />
            ))}
          </RowGroup>
        </RadioGroup>
      </Section>

      <CouncilLabelsSection
        savedLabels={savedLabels}
        disabled={disabled}
        onWrite={labels => {
          writeCouncil({ ...council, required_labels: labels });
        }}
      />
      <View style={{ height: TAB_SCREEN_TRAILING_GAP }} pointerEvents="none" />
    </View>
  );

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('codeReviewer.council.title')} subtitle={scopeTitle} />
      <View className="flex-1" style={frameStyle} onLayout={onFrameLayout}>
        <FlashList<SelectedRepository>
          ref={listRef}
          style={LIST_STYLE}
          data={selectedRepositories}
          extraData={rowExtraData}
          keyExtractor={(item: SelectedRepository | undefined, index) =>
            item ? String(item.id) : String(index)
          }
          renderItem={renderRepository}
          onScroll={onListScroll}
          scrollEventThrottle={16}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={listHeader}
          ListFooterComponent={listFooter}
        />
      </View>
    </View>
  );
}
