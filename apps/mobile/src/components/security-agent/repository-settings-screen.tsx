/* eslint-disable max-lines -- the picker draws its rows, the mode choice, and every read state (loading, paused, failed, empty) from one screen; splitting would re-encode the same hooks */
import { isPersonalSecurityScope } from '@kilocode/app-shared/security-agent';
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { ExternalLink, FolderGit2 } from '@/components/ui/icons';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';
import { useStyleSideInsets } from '@/lib/screen-insets';

import { SettingsRecoveryStatus } from '@/components/security-agent/settings-recovery-status';
import { SettingsSaveButton } from '@/components/security-agent/settings-save-button';
import { useSettingsSaveFeedback } from '@/components/security-agent/settings-save-feedback';
import { EmptyState, StateAction } from '@/components/empty-state';
import { PlatformErrorScreen } from '@/components/platform-error-screen';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { classifyListBody } from '@/lib/query/list-body-state';
import {
  classifyReadFailureVariant,
  isReadPausedBeforeData,
} from '@/lib/query/read-failure-variant';
import { OrphanedFindingsCard } from '@/components/security-agent/orphaned-findings-card';
import { RepoToggleRow } from '@/components/repo-toggle-row';
import { ScreenHeader } from '@/components/screen-header';
import { QueryError } from '@/components/query-error';
import { useTabBarBottomPadding } from '@/components/tab-screen';
import { ChoiceRow } from '@/components/ui/choice-row';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { openAppShellHandoff } from '@/lib/app-shell-handoff';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  useSecurityAgentSettingsRedirect,
  useSettingsBackGuard,
} from '@/lib/hooks/use-settings-back-guard';
import { useInvalidateSecurityAgentRepositoryCount } from '@/lib/hooks/use-invalidate-security-agent-repository-count';
import {
  useRetrySecurityAgentConfig,
  useRetrySecurityAgentRepositories,
  useRetrySecurityAgentSettings,
  useSaveSecurityAgentConfig,
  useSecurityAgentCapability,
  useSecurityAgentConfig,
  useSecurityAgentRepositories,
} from '@/lib/hooks/use-security-agent';
import { useOrphanedRepositories } from '@/lib/hooks/use-security-orphaned-findings';
import { type FlattenedSecurityAgentConfig, type SecurityAgentConfig } from '@/lib/security-agent';

type RepositorySelectionMode = SecurityAgentConfig['repositorySelectionMode'];

/** The repository rows the picker lists; derived from the hook so the row shape cannot drift. */
type RepositoryRow = NonNullable<ReturnType<typeof useSecurityAgentRepositories>['data']>[number];

// FlashList takes `contentContainerStyle`, not className, so the body carries
// only the tab-bar band and the safe-area side insets; the page gutter lives on
// the rows and the header, whose row primitives draw their own `px-4`.
const listStyle = { flex: 1 } satisfies ViewStyle;

type RepositorySelectionListener = () => void;

type RepositorySelectionStore = {
  getSelectedIds: () => number[];
  getHasSelection: () => boolean;
  getIsDirty: () => boolean;
  subscribeSummary: (listener: RepositorySelectionListener) => () => void;
  subscribeToId: (id: number, listener: RepositorySelectionListener) => () => void;
  isSelected: (id: number) => boolean;
  toggle: (id: number) => void;
  hydrate: (ids: readonly number[]) => void;
  commitBaseline: (ids: readonly number[]) => void;
};

// Selection lives in one screen-scoped store so each row can subscribe to its
// own id and bail out of re-renders for every other toggle. The screen itself
// subscribes only to the derived scalar has-selection and dirty booleans, and
// reads the full id list only when saving.
function createRepositorySelectionStore(): RepositorySelectionStore {
  let selectedSet = new Set<number>();
  let baselineSet = new Set<number>();
  // Symmetric difference between `selectedSet` and `baselineSet`.
  let diffCount = 0;
  const summaryListeners = new Set<RepositorySelectionListener>();
  const idListeners = new Map<number, Set<RepositorySelectionListener>>();

  const notifyId = (id: number) => {
    const listenersForId = idListeners.get(id);
    if (!listenersForId) {
      return;
    }
    for (const listener of listenersForId) {
      listener();
    }
  };

  const notifySummaryIfChanged = (previousHasSelection: boolean, previousDirty: boolean) => {
    if (previousHasSelection === selectedSet.size > 0 && previousDirty === diffCount > 0) {
      return;
    }
    for (const listener of summaryListeners) {
      listener();
    }
  };

  const countDiff = () => {
    let count = 0;
    for (const id of selectedSet) {
      if (!baselineSet.has(id)) {
        count += 1;
      }
    }
    for (const id of baselineSet) {
      if (!selectedSet.has(id)) {
        count += 1;
      }
    }
    return count;
  };

  const hydrate = (ids: readonly number[]) => {
    const previousHasSelection = selectedSet.size > 0;
    const previousDirty = diffCount > 0;
    const previousSet = selectedSet;
    const nextSet = new Set(ids);
    selectedSet = nextSet;
    baselineSet = new Set(nextSet);
    diffCount = 0;
    for (const id of previousSet) {
      if (!nextSet.has(id)) {
        notifyId(id);
      }
    }
    for (const id of nextSet) {
      if (!previousSet.has(id)) {
        notifyId(id);
      }
    }
    notifySummaryIfChanged(previousHasSelection, previousDirty);
  };

  const commitBaseline = (ids: readonly number[]) => {
    const previousHasSelection = selectedSet.size > 0;
    const previousDirty = diffCount > 0;
    baselineSet = new Set(ids);
    diffCount = countDiff();
    notifySummaryIfChanged(previousHasSelection, previousDirty);
  };

  return {
    getSelectedIds: () => [...selectedSet],
    getHasSelection: () => selectedSet.size > 0,
    getIsDirty: () => diffCount > 0,
    subscribeSummary: listener => {
      summaryListeners.add(listener);
      return () => {
        summaryListeners.delete(listener);
      };
    },
    subscribeToId: (id, listener) => {
      let listenersForId = idListeners.get(id);
      if (!listenersForId) {
        listenersForId = new Set();
        idListeners.set(id, listenersForId);
      }
      listenersForId.add(listener);
      return () => {
        const current = idListeners.get(id);
        if (!current) {
          return;
        }
        current.delete(listener);
        if (current.size === 0) {
          idListeners.delete(id);
        }
      };
    },
    isSelected: id => selectedSet.has(id),
    toggle: id => {
      const previousHasSelection = selectedSet.size > 0;
      const previousDirty = diffCount > 0;
      if (selectedSet.has(id)) {
        selectedSet.delete(id);
        diffCount += baselineSet.has(id) ? 1 : -1;
      } else {
        selectedSet.add(id);
        diffCount += baselineSet.has(id) ? -1 : 1;
      }
      notifyId(id);
      notifySummaryIfChanged(previousHasSelection, previousDirty);
    },
    hydrate,
    commitBaseline,
  };
}

type RepositoryPickerCellProps = Readonly<{
  repo: RepositoryRow;
  index: number;
  repositoryCount: number;
  selectionStore: RepositorySelectionStore;
  disabled: boolean;
}>;

const RepositoryPickerCell = memo(function RepositoryPickerCell({
  repo,
  index,
  repositoryCount,
  selectionStore,
  disabled,
}: RepositoryPickerCellProps) {
  const subscribe = useCallback(
    (listener: RepositorySelectionListener) => selectionStore.subscribeToId(repo.id, listener),
    [selectionStore, repo.id]
  );
  const getSelected = useCallback(
    () => selectionStore.isSelected(repo.id),
    [selectionStore, repo.id]
  );
  const selected = useSyncExternalStore(subscribe, getSelected, getSelected);
  const toggle = useCallback(() => {
    selectionStore.toggle(repo.id);
  }, [selectionStore, repo.id]);

  return (
    // The picker is one grouped card inside the full-bleed list, so each
    // virtualized cell draws its own rounded end, surface and separator and
    // the page gutter lives here rather than on the list.
    <RowGroupItem
      position={rowGroupPosition({
        first: index === 0,
        last: index === repositoryCount - 1,
      })}
      className="mx-4"
    >
      <RepoToggleRow repo={repo} selected={selected} disabled={disabled} onPress={toggle} />
    </RowGroupItem>
  );
});

const EMPTY_REPOSITORIES: readonly RepositoryRow[] = [];
const keyExtractor = (repo: RepositoryRow) => String(repo.id);
const getItemType = () => 'repo';

function RepositorySettingsSkeleton() {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.repositories')} />
      <View className={SCREEN_BODY_CLASS}>
        <RowGroup>
          <RowSkeleton />
          <RowSkeleton />
        </RowGroup>
        {/* The picker's rows are one grouped card, so the reserve is one. */}
        <RowGroup>
          <RowSkeleton />
          <RowSkeleton />
        </RowGroup>
      </View>
    </View>
  );
}

export function RepositorySettingsScreen({ scope }: Readonly<{ scope: string }>) {
  const { t } = useTranslation();
  const capability = useSecurityAgentCapability(scope);
  // Only a settled denial disables the controls: a failed or still-unanswered role
  // read is not evidence that the viewer cannot manage the settings.
  const readOnly = capability.status === 'denied';
  // The card's Clear is irreversible, so it opens only on a settled grant: a
  // role read that is still pending or has failed is not one.
  const canManageOrphanedFindings = capability.status === 'allowed';
  const settingsRecovery = useRetrySecurityAgentSettings(scope);
  const config = useSecurityAgentConfig(scope);
  const repositories = useSecurityAgentRepositories(scope);
  const invalidateRepositoryCount = useInvalidateSecurityAgentRepositoryCount(scope);
  // Independent of the config read: starting it here rather than inside the
  // card below lets it run in parallel with config and repositories instead of
  // waiting for the config gate to open.
  const orphanedRepositories = useOrphanedRepositories(scope);
  // Both reads can be paused by the online manager, and a refetch on a read
  // with no data reuses the paused promise. The deliberate attempts reach the
  // server, so the paused branches below use them and not `refetch()`.
  const configPausedRetry = useRetrySecurityAgentConfig(scope);
  const repositoriesPausedRetry = useRetrySecurityAgentRepositories(scope);
  const save = useSaveSecurityAgentConfig(scope, { announceFailed: false });
  const feedback = useSettingsSaveFeedback();
  const connectivity = useCommittedConnectivityStatus();
  const capabilityPaused = isReadPausedBeforeData({ ...capability, connectivity });

  const [mode, setMode] = useState<RepositorySelectionMode>('all');
  const [selectionStore] = useState(createRepositorySelectionStore);
  const hasSelection = useSyncExternalStore(
    selectionStore.subscribeSummary,
    selectionStore.getHasSelection,
    selectionStore.getHasSelection
  );
  const isSelectionDirty = useSyncExternalStore(
    selectionStore.subscribeSummary,
    selectionStore.getIsDirty,
    selectionStore.getIsDirty
  );
  // The saved baseline the draft is compared against. State rather than a ref:
  // a successful save must re-render, so `dirty` (and the back guard that
  // reads it) reflects the saved values by the time the header action leaves.
  const [baseline, setBaseline] = useState<Partial<FlattenedSecurityAgentConfig> | null>(null);

  // Local state initialized from the loaded config exactly once — later
  // config refetches (e.g. after this screen's own save) shouldn't clobber
  // in-progress edits.
  useEffect(() => {
    if (baseline !== null || !config.data) {
      return;
    }
    setBaseline(config.data);
    setMode(config.data.repositorySelectionMode);
    selectionStore.hydrate(config.data.selectedRepositoryIds);
  }, [baseline, config.data, selectionStore]);

  // The repositories screen stays reachable while the agent is disabled so a
  // user with integration repos but no effective selection can pick repos and
  // then enable (the overview's "Select repositories" CTA lands here). Opt out
  // of the disabled-state redirect; every other sub-screen keeps it.
  useSecurityAgentSettingsRedirect(scope, config.data?.isEnabled, { skipRedirect: true });

  const valid = mode === 'all' || hasSelection;
  const dirty =
    baseline !== null && (isSelectionDirty || mode !== baseline.repositorySelectionMode);

  const handleSave = () => {
    const patch = {
      repositorySelectionMode: mode,
      selectedRepositoryIds: selectionStore.getSelectedIds(),
    };
    return feedback.run(async () => {
      await save.mutateAsync(patch);
      selectionStore.commitBaseline(patch.selectedRepositoryIds);
      setBaseline(previous => ({ ...previous, ...patch }));
    });
  };

  const { onBack, skipNextGuardRef, dialog } = useSettingsBackGuard({
    dirty,
    valid,
    // These screens never ask a destructive question of their own: a save
    // here always persists.
    onSave: async () => {
      await handleSave();
      return 'saved';
    },
  });

  const paddingBottom = useTabBarBottomPadding();
  const insets = useStyleSideInsets();
  // One content-container style for the whole list, so every row — recycled or
  // not — starts at the same offset and a rotation re-derives it once.
  const listContentContainerStyle = useMemo(
    () => ({
      paddingTop: 12,
      paddingLeft: insets.left,
      paddingRight: insets.right,
      paddingBottom,
    }),
    [insets.left, insets.right, paddingBottom]
  );

  // The rendered count decides each cell's rounded end, so it is read once and
  // carried into the renderer rather than re-derived per cell.
  const repositoryCount = repositories.data?.length ?? 0;
  const showRepositoryStates = mode === 'selected';
  const hasRepositories = repositoryCount > 0;
  // A loading, failed, or not-yet-fetched repository query must not read as
  // zero repositories. Only a delivered read may claim the list is empty: a
  // read paused by lost connectivity delivered nothing and names the
  // connection with Retry instead.
  const repositoriesBody = classifyListBody({
    rowCount: repositoryCount,
    hasDeliveredData: repositories.data !== undefined,
    // Only a failed read with nothing delivered is a body failure: a delivered
    // row set keeps the rows and the banner above them.
    isError: repositories.isError && repositories.data === undefined,
    isFetching: repositories.isFetching,
    fetchStatus: repositories.fetchStatus,
    connectivityKnown: connectivity !== 'unknown',
  });
  const repositoriesFailed =
    repositoriesBody.status === 'error' ||
    (repositoriesBody.status === 'rows' && repositories.isError) ||
    // A refetch that failed over a delivered `[]` still has to say so: the
    // cached empty grant is not evidence that the access is still empty.
    (repositoriesBody.status === 'empty' && repositories.isError);
  // A settled empty grant leaves nothing to choose between: both modes select
  // from the same empty list, so the pair stays visible (it says what the
  // setting is) but no longer claims a choice the reader cannot make.
  const noRepositoriesAvailable = repositoriesBody.status === 'empty';
  // An empty grant is the one repository state that is not about the mode: with
  // nothing accessible there is nothing to select and nothing to sync whichever
  // mode is stored, and widening the app's access is the only way out. Naming it
  // only in `selected` mode left the disabled agent's "Select repositories" row
  // landing on a screen whose only controls were the two mode choices. Only a
  // delivered empty answer reaches the section in `all` mode — a cached `[]`
  // counts as delivered and renders the state with its Manage access control —
  // so a read that delivered nothing still cannot draw a label with no control.
  const showRepositorySection = showRepositoryStates || repositoriesBody.status === 'empty';

  // Retry hooks return fresh objects on every render, so the header holds a
  // stable callback that reaches the latest handler while still re-rendering
  // when the visible `isRetrying` flag changes.
  const settingsRecoveryRef = useRef(settingsRecovery);
  settingsRecoveryRef.current = settingsRecovery;
  const retrySettings = useCallback(() => {
    void settingsRecoveryRef.current.retry();
  }, []);
  const repositoriesPausedRetryRef = useRef(repositoriesPausedRetry);
  repositoriesPausedRetryRef.current = repositoriesPausedRetry;
  const retryRepositoriesPaused = useCallback(() => {
    void repositoriesPausedRetryRef.current.retry();
  }, []);

  // The GitHub settings page is where installation access is widened on the
  // web, and `openAppShellHandoff` resolves when that page closes — on both
  // platforms it awaits the browser's own dismissal (a launch or mint it could
  // not complete is toasted by that helper and still resolves). Reading the
  // repository list again on that return edge is what makes a grant show up
  // here: without it the cached empty answer stays fresh for the whole stale
  // window, and the disabled agent's enable rule counts exactly these
  // repositories.
  const manageAccessRef = useRef<() => Promise<void>>(() => Promise.resolve());
  manageAccessRef.current = async () => {
    const orgId = isPersonalSecurityScope(scope) ? undefined : scope;
    await openAppShellHandoff(
      { page: 'github-app', ...(orgId ? { organizationId: orgId } : {}) },
      { label: t('securityAgent.repositories.githubAppSettings') }
    );
    await Promise.all([repositories.refetch(), invalidateRepositoryCount()]);
  };
  const manageAccess = useCallback(() => {
    void manageAccessRef.current();
  }, []);

  // Hoisted so the FlashList keeps one renderer identity across toggles and
  // re-renders only the rows whose `selected` actually changed.
  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<RepositoryRow>) => (
      <RepositoryPickerCell
        repo={item}
        index={index}
        repositoryCount={repositoryCount}
        selectionStore={selectionStore}
        disabled={readOnly}
      />
    ),
    [readOnly, repositoryCount, selectionStore]
  );

  // Everything above the rows (permission note, mode choice, and — in selected
  // mode — the loading / error / empty branches) rides on the list header so
  // the rendered order and paddings are unchanged from the ScrollView version.
  // Memoized so selection transitions that do not change any header input keep
  // the exact same element instance.
  const listHeader = useMemo(
    () => (
      <View className="gap-6 px-4 pt-3">
        {capability.status === 'error' || capabilityPaused ? (
          <SettingsRecoveryStatus
            message={t('securityAgent.settingsOverview.couldNotLoadPermissions')}
            isRetrying={settingsRecovery.isRetrying}
            onRetry={retrySettings}
          />
        ) : null}
        {readOnly && (
          <Text className="text-center text-xs text-muted-foreground">
            {t('securityAgent.sla.permissionNote')}
          </Text>
        )}
        <OrphanedFindingsCard
          scope={scope}
          canManage={canManageOrphanedFindings}
          orphanedRepositories={orphanedRepositories.data}
        />
        <RadioGroup label={t('common.repositories')}>
          <RowGroup>
            {(['all', 'selected'] as const).map(option => (
              <ChoiceRow
                key={option}
                label={
                  option === 'all' ? t('common.allRepositories') : t('common.selectedRepositories')
                }
                selected={mode === option}
                disabled={readOnly || noRepositoriesAvailable}
                onPress={() => {
                  setMode(option);
                }}
              />
            ))}
          </RowGroup>
        </RadioGroup>

        {showRepositorySection && (
          // The empty state's own title already says "No repositories", so a
          // section label above it only repeats the screen title.
          <Section
            label={repositoriesBody.status === 'empty' ? undefined : t('common.repositories')}
          >
            {repositoriesBody.status === 'loading' && (
              <RowGroup>
                <RowSkeleton />
                <RowSkeleton />
              </RowGroup>
            )}
            {repositoriesFailed && (
              <QueryError
                variant={classifyReadFailureVariant({
                  errors: repositories.error ? [repositories.error] : [],
                  isPaused: repositories.fetchStatus === 'paused',
                  connectivity,
                })}
                placement="top"
                title={t('common.couldNotLoadRepositories')}
                onRetry={retryRepositoriesPaused}
                isRetrying={repositoriesPausedRetry.isRetrying}
              />
            )}
            {repositoriesBody.status === 'empty' ? (
              <EmptyState
                placement="top"
                icon={FolderGit2}
                title={t('securityAgent.repositories.noRepositories')}
                description={t('securityAgent.repositories.noRepositoriesDescription')}
                action={
                  <StateAction
                    label={t('securityAgent.repositories.manageAccess')}
                    icon={ExternalLink}
                    onPress={manageAccess}
                  />
                }
              />
            ) : null}
          </Section>
        )}
      </View>
    ),
    [
      capability.status,
      capabilityPaused,
      canManageOrphanedFindings,
      connectivity,
      manageAccess,
      mode,
      noRepositoriesAvailable,
      orphanedRepositories.data,
      readOnly,
      repositories.error,
      repositories.fetchStatus,
      repositoriesBody.status,
      repositoriesFailed,
      repositoriesPausedRetry.isRetrying,
      retryRepositoriesPaused,
      retrySettings,
      scope,
      settingsRecovery.isRetrying,
      showRepositorySection,
      t,
    ]
  );

  const listFooter = useMemo(
    () =>
      showRepositoryStates &&
      // Keyed on the rows the body shows, so a delivered row set under a failed
      // refetch keeps the "select at least one" line beside them.
      repositoriesBody.status === 'rows' &&
      hasRepositories &&
      !hasSelection ? (
        <Text className="px-4 pt-3 text-xs text-destructive">
          {t('securityAgent.repositories.selectAtLeastOne')}
        </Text>
      ) : null,
    [hasRepositories, hasSelection, repositoriesBody.status, showRepositoryStates, t]
  );

  if (config.isError && !config.data) {
    // The error title names what failed and the classified variant supplies the
    // cause and next step; naming the failed action in both said neither.
    return (
      <PlatformErrorScreen
        title={t('common.repositories')}
        errorTitle={t('securityAgent.repositories.couldNotLoad')}
        variant={classifyReadFailureVariant({
          errors: [config.error],
          isPaused: config.fetchStatus === 'paused',
          connectivity,
        })}
        onRetry={() => void config.refetch()}
      />
    );
  }
  // A first config read the online manager paused (connectivity known) can
  // never finish: the skeleton gate would hold it until connectivity returns.
  // Name the connection and offer the deliberate retry instead.
  if (isReadPausedBeforeData({ ...config, connectivity })) {
    return (
      <PlatformErrorScreen
        title={t('common.repositories')}
        errorTitle={t('securityAgent.repositories.couldNotLoad')}
        variant="offline"
        onRetry={() => {
          void configPausedRetry.retry();
        }}
        isRetrying={configPausedRetry.isRetrying}
      />
    );
  }
  if (config.isLoading || !config.data) {
    return <RepositorySettingsSkeleton />;
  }

  // The ScrollView cannot hold a virtualized list, so the picker's rows live in
  // this FlashList and stop mounting every repository in one commit. Its data
  // is the delivered row set whenever the body has one to show — including
  // under a failed refetch, where the banner rides above the rows — and is
  // empty only outside selected mode or before a read delivered.
  const listData =
    showRepositoryStates &&
    (repositoriesBody.status === 'rows' || repositoriesBody.status === 'empty')
      ? (repositories.data ?? EMPTY_REPOSITORIES)
      : EMPTY_REPOSITORIES;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('common.repositories')}
        onBack={onBack}
        headerRight={
          readOnly ? undefined : (
            <SettingsSaveButton
              dirty={dirty}
              valid={valid}
              pending={save.isPending}
              onSave={handleSave}
              skipNextGuardRef={skipNextGuardRef}
            />
          )
        }
      />
      {feedback.node}
      <FlashList
        style={listStyle}
        data={listData}
        renderItem={renderItem}
        keyExtractor={keyExtractor}
        getItemType={getItemType}
        contentContainerStyle={listContentContainerStyle}
        ListHeaderComponent={listHeader}
        ListFooterComponent={listFooter}
      />
      {dialog}
    </View>
  );
}
