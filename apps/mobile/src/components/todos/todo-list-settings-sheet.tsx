/* eslint-disable max-lines -- the sheet keeps its membership gate, pending states, and form contract together */
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BackHandler, Pressable, View } from 'react-native';

import { normalizeAgentMode } from '@/components/agents/mode-normalize';
import { ModeSelector } from '@/components/agents/mode-selector';
import { ModelSelector } from '@/components/agents/model-selector';
import { detectRepositoryPlatform } from '@/components/agents/new-session-repository-state';
import { RepoSelector } from '@/components/agents/repo-selector';
import { buildRepoSections } from '@/components/agents/repo-sections';
import { PickerSheet } from '@/components/picker-sheet';
import { NameField } from '@/components/todos/list-settings-name-field';
import { ListSettingsPendingSheet } from '@/components/todos/list-settings-pending-sheet';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import { useSheetDismissGuard } from '@/components/ui/use-sheet-dismiss-guard';
import { useAvailableModels } from '@/lib/hooks/use-available-models';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { createGatewayOption } from '@/lib/hooks/use-session-model-options';
import { reportNothing, useTodoListMutations, useTodoLists } from '@/lib/hooks/use-todos';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { type ModelPickerBridge, type RepoPickerBridge } from '@/lib/picker-bridge';
import { modelPickerSlot, repoPickerSlot, UNFENCED_ROUTE_KEY } from '@/lib/route-registry';
import {
  TODO_LIST_EMOJI_MAX_LENGTH,
  TODO_LIST_NAME_MAX_LENGTH,
  todoListGitUrl,
  todoListRepoSelection,
} from '@/lib/todos/todo-model';
import { todoListPath } from '@/lib/todos/todo-routes';
import { type TodoList } from '@/lib/todos/todo-types';
import { useNewSessionRepos } from '@/lib/use-new-session-repos';

type ListSettingsFormProps = {
  list: TodoList | null;
  organizationId: string | null;
  /** Server-authoritative account the list belongs to; personal label for personal scope. */
  eyebrow: string;
  /** `'back'` returns to the sheet that opened this one instead of opening the new list. */
  afterCreate: 'open' | 'back';
};

function FieldLabel({ children }: Readonly<{ children: string }>) {
  return <Text className="text-sm font-medium text-foreground">{children}</Text>;
}

function ListSettingsForm({
  list,
  organizationId,
  eyebrow,
  afterCreate,
}: Readonly<ListSettingsFormProps>) {
  const router = useRouter();
  // The post-create hand-off swaps this sheet for the new list in one
  // native-stack commit; a literal `router.replace` crashes Android Fabric
  // there, so it goes through the push-then-retire hook.
  const stackSafeRouter = useStackSafeReplace();
  const { t } = useTranslation();
  const colors = useThemeColors();
  const headerTopInset = useFormSheetHeaderTopInset();
  const { create, update } = useTodoListMutations(organizationId, reportNothing);
  const scope = organizationId ?? undefined;
  const [repoPickerOpened, setRepoPickerOpened] = useState(false);
  const [modelPickerOpened, setModelPickerOpened] = useState(false);
  // Declared before the bridge sync effect that closes over it as a dependency.
  const [gitUrl, setGitUrl] = useState(list?.gitUrl ?? null);
  // Both pickers fetch only after the user opens them: reopening the list
  // settings sheet to edit a name or emoji must not touch provider lists, the
  // recent-repository ranking, or the model catalog.
  const { repositories, recents, providerQueriesResolved } = useNewSessionRepos({
    organizationId: scope,
    enabled: repoPickerOpened,
  });
  const {
    models,
    isLoading: isLoadingModels,
    isFetched: isFetchedModels,
    refetch: catalogRefetch,
  } = useAvailableModels(scope, 'member', { enabled: modelPickerOpened });
  const repoLoading = repoPickerOpened && !providerQueriesResolved;
  const catalogLoaded = models.length > 0 || (isFetchedModels && !isLoadingModels);
  const modelCatalogLoading = modelPickerOpened && !catalogLoaded && isLoadingModels;
  const sessionModels = useMemo(() => models.map(model => createGatewayOption(model)), [models]);

  // The slot bridges are written by the picker triggers. These refs identify
  // the bridge this sheet owns, so deferred updates never overwrite another
  // screen's bridge or write after the picker closed and cleared its slot.
  const ownedRepoBridgeRef = useRef<RepoPickerBridge | null>(null);
  const ownedModelBridgeRef = useRef<ModelPickerBridge | null>(null);

  const handleRepoOpen = useCallback(() => {
    setRepoPickerOpened(true);
    ownedRepoBridgeRef.current = repoPickerSlot.get(UNFENCED_ROUTE_KEY) ?? null;
  }, []);

  const handleModelOpen = useCallback(() => {
    setModelPickerOpened(true);
    ownedModelBridgeRef.current = modelPickerSlot.get(UNFENCED_ROUTE_KEY) ?? null;
  }, []);

  const handleRepoChange = useCallback((selection: string) => {
    setGitUrl(todoListGitUrl(selection));
  }, []);

  const handleModelSelect = useCallback((modelId: string, nextVariant: string) => {
    setModel(modelId);
    setVariant(nextVariant || null);
  }, []);

  useEffect(() => {
    if (!repoPickerOpened) {
      return;
    }
    const current = repoPickerSlot.get(UNFENCED_ROUTE_KEY);
    if (!ownedRepoBridgeRef.current || current !== ownedRepoBridgeRef.current) {
      return;
    }
    const next: RepoPickerBridge = {
      ...current,
      sections: buildRepoSections({ repositories, recents }),
      currentValue: todoListRepoSelection(gitUrl, repositories),
      isLoading: repoLoading,
    };
    ownedRepoBridgeRef.current = next;
    repoPickerSlot.set(UNFENCED_ROUTE_KEY, next);
  }, [repoPickerOpened, repositories, recents, repoLoading, gitUrl]);

  useEffect(() => {
    if (!modelPickerOpened) {
      return;
    }
    const current = modelPickerSlot.get(UNFENCED_ROUTE_KEY);
    if (!ownedModelBridgeRef.current || current !== ownedModelBridgeRef.current) {
      return;
    }
    const next: ModelPickerBridge = {
      ...current,
      options: sessionModels,
      isLoading: modelCatalogLoading,
    };
    ownedModelBridgeRef.current = next;
    modelPickerSlot.set(UNFENCED_ROUTE_KEY, next);
  }, [modelPickerOpened, sessionModels, modelCatalogLoading]);

  const nameRef = useRef(list?.name ?? '');
  const emojiRef = useRef(list?.emoji ?? '');
  // The first render's stored text: `defaultValue` must not follow the cached
  // list, or a failed update rolling back would overwrite what the user typed.
  const [storedName] = useState(list?.name ?? '');
  const [storedEmoji] = useState(list?.emoji ?? '');
  const [hasName, setHasName] = useState(Boolean(list?.name.trim()));
  const [mode, setMode] = useState(list?.mode ?? null);
  const [model, setModel] = useState(list?.model ?? null);
  const [variant, setVariant] = useState(list?.variant ?? null);
  const [saveFailed, setSaveFailed] = useState(false);
  const savingRef = useRef(false);
  const saving = create.isPending || update.isPending;

  const { requestClose, dialog } = useSheetDismissGuard({
    isDirty: () =>
      nameRef.current !== (list?.name ?? '') ||
      emojiRef.current !== (list?.emoji ?? '') ||
      gitUrl !== (list?.gitUrl ?? null) ||
      mode !== (list?.mode ?? null) ||
      model !== (list?.model ?? null) ||
      variant !== (list?.variant ?? null),
    onDiscard: () => {
      router.back();
    },
  });

  // The screen is a native formSheet whose swipe is off, so Android Back is the
  // one dismissal the platform still offers; it asks the same question. Scoped
  // to focus: the repository, mode and model pickers push above this screen and
  // own their own Back.
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        requestCloseRef.current();
        return true;
      });
      return () => {
        subscription.remove();
      };
    }, [])
  );

  async function save() {
    const trimmedName = nameRef.current.trim();
    if (trimmedName.length === 0 || savingRef.current) {
      return;
    }
    const trimmedEmoji = emojiRef.current.trim();
    const fields = {
      name: trimmedName,
      emoji: trimmedEmoji.length > 0 ? trimmedEmoji : null,
      gitUrl,
      mode,
      model,
      variant,
    };
    savingRef.current = true;
    setSaveFailed(false);
    try {
      // An existing list updates in place; a new one is created in the route's
      // context. Either way the sheet closes only once the write succeeded.
      if (list) {
        await update.mutateAsync({ id: list.id, ...fields });
        router.back();
      } else {
        const created = await create.mutateAsync({ organizationId, ...fields });
        if (afterCreate === 'back') {
          router.back();
        } else {
          // Replace the form sheet with the created list: Back from the list then
          // lands on the lists view the sheet was opened from.
          stackSafeRouter.replace(todoListPath(created.id));
        }
      }
    } catch {
      // The fields and the sheet stay, so the user can retry in place; the
      // status line below the fields is this save's only error surface.
      setSaveFailed(true);
    } finally {
      savingRef.current = false;
    }
  }

  return (
    <>
      <PickerSheet
        title={list ? t('todos.listSettings.title') : t('todos.lists.newList')}
        eyebrow={eyebrow}
        doneLabel={t('common.save')}
        onDone={() => {
          void save();
        }}
        onCancel={requestClose}
        disabled={saving}
        doneDisabled={!hasName || saving}
        topInset={headerTopInset}
      >
        <View className="gap-5 px-4 pt-2">
          {/* The two boxes sit on one line. A translated label can wrap in the
              80 pt emoji column (Arabic "الرموز التعبيرية" takes two lines), so
              the columns are bottom-aligned: the boxes stay level with each
              other whatever the label above them does. */}
          <View className="flex-row items-end gap-3">
            <View className="w-20 gap-2">
              <FieldLabel>{t('todos.listSettings.emoji')}</FieldLabel>
              <Input
                defaultValue={storedEmoji}
                onChangeText={text => {
                  emojiRef.current = text;
                }}
                maxLength={TODO_LIST_EMOJI_MAX_LENGTH}
                accessibilityLabel={t('todos.listSettings.emoji')}
                className="rounded-md border border-input bg-background text-base text-foreground"
              />
            </View>
            <View className="min-w-0 flex-1 gap-2">
              <FieldLabel>{t('todos.listSettings.name')}</FieldLabel>
              <NameField
                defaultValue={storedName}
                autoFocus={!list}
                onChangeText={text => {
                  nameRef.current = text;
                  const next = text.trim().length > 0;
                  setHasName(current => (current === next ? current : next));
                }}
                onSubmitEditing={() => {
                  void save();
                }}
                maxLength={TODO_LIST_NAME_MAX_LENGTH}
                placeholder={t('todos.listSettings.namePlaceholder')}
                accessibilityLabel={t('todos.listSettings.name')}
              />
            </View>
          </View>

          <Text className="text-sm text-muted-foreground">
            {t('todos.listSettings.defaultsHint')}
          </Text>

          <View className="gap-2">
            <View className="flex-row items-center justify-between">
              <FieldLabel>{t('common.repository')}</FieldLabel>
              {gitUrl ? (
                <Pressable
                  onPress={() => {
                    setGitUrl(null);
                  }}
                  hitSlop={8}
                  accessibilityRole="button"
                  className="active:opacity-70"
                >
                  <Text className="text-sm text-primary">{t('todos.lists.noRepository')}</Text>
                </Pressable>
              ) : null}
            </View>
            <RepoSelector
              value={
                repoPickerOpened || detectRepositoryPlatform(gitUrl)
                  ? todoListRepoSelection(gitUrl, repositories)
                  : (gitUrl ?? '')
              }
              repositories={repositories}
              recents={recents}
              isLoading={repoLoading}
              organizationId={organizationId}
              deferRows={!repoPickerOpened}
              onOpen={handleRepoOpen}
              onChange={handleRepoChange}
            />
          </View>

          {/* One picker style for the form: the mode and model use the same
              select box as the repository above, not the composer's chips. */}
          <View className="gap-2">
            <FieldLabel>{t('todos.listSettings.mode')}</FieldLabel>
            <ModeSelector
              presentation="field"
              value={normalizeAgentMode(mode ?? undefined)}
              onChange={next => {
                setMode(next);
              }}
            />
          </View>

          <ModelSelector
            presentation="field"
            value={model ?? ''}
            variant={variant ?? ''}
            options={models}
            isLoading={modelCatalogLoading}
            optionsDeferred={!modelPickerOpened}
            onOpen={handleModelOpen}
            onRetryModels={() => {
              void catalogRefetch();
            }}
            acceptsVariant
            onSelect={handleModelSelect}
          />
          {saving ? <ActivityIndicator color={colors.mutedForeground} /> : null}
          <AccessibleStatus
            message={
              saveFailed
                ? t(list ? 'todos.listSettings.saveFailed' : 'todos.lists.createFailed')
                : null
            }
            className="text-sm"
          />
        </View>
      </PickerSheet>
      {dialog}
    </>
  );
}

type ListSettingsContentProps = {
  listId: string | null;
  organizationId: string | null;
  eyebrow: string;
  afterCreate: 'open' | 'back';
};

function ListSettingsContent({
  listId,
  organizationId,
  eyebrow,
  afterCreate,
}: Readonly<ListSettingsContentProps>) {
  const router = useRouter();
  const { t } = useTranslation();
  const lists = useTodoLists(organizationId, listId !== null);

  if (listId === null) {
    return (
      <ListSettingsForm
        list={null}
        organizationId={organizationId}
        eyebrow={eyebrow}
        afterCreate={afterCreate}
      />
    );
  }
  const list = lists.data?.find(candidate => candidate.id === listId);
  if (list) {
    return (
      <ListSettingsForm
        key={list.id}
        list={list}
        organizationId={organizationId}
        eyebrow={eyebrow}
        afterCreate={afterCreate}
      />
    );
  }
  return (
    <ListSettingsPendingSheet
      title={t('todos.listSettings.title')}
      eyebrow={eyebrow}
      isError={lists.isError}
      isFetching={lists.isFetching}
      isSuccess={lists.isSuccess}
      onRetry={() => void lists.refetch()}
      onDone={() => {
        router.back();
      }}
    />
  );
}

/**
 * Resolves the route's organization id against a memberships answer that
 * settled after this mount before anything org-scoped mounts. A snapshot
 * restored from the read cache names a previous run's memberships, so the gate
 * asks for a fresh answer and keeps the pending state until it lands. Once a
 * post-mount answer has landed the gate stays settled: a later background
 * refetch keeps the mounted form and its unsaved edits. While the list is
 * unresolved or failed it shows the pending state; a settled miss or malformed
 * route parameter is access-denied, never a silent personal fallback.
 */
function OrganizationListSettingsGate({
  listId,
  organizationId,
  afterCreate,
}: Readonly<{
  listId: string | null;
  organizationId: string;
  afterCreate: 'open' | 'back';
}>) {
  const router = useRouter();
  const { t } = useTranslation();
  const {
    data: memberships,
    isError,
    isFetching,
    isFetchedAfterMount,
    refetch,
  } = useOrganizationsList();
  const confirmationAsked = useRef(false);
  const title = listId === null ? t('todos.lists.newList') : t('todos.listSettings.title');
  // A restored list can be fresh enough that the query does not fetch on its
  // own. Ask for the answer this mount still owes, once, so the gate settles.
  useEffect(() => {
    if (isFetchedAfterMount || isFetching || isError || confirmationAsked.current) {
      return;
    }
    confirmationAsked.current = true;
    void refetch();
  }, [isFetchedAfterMount, isFetching, isError, refetch]);
  const membershipsSettled = isFetchedAfterMount;
  const organization = memberships?.find(candidate => candidate.organizationId === organizationId);

  if (isError) {
    return (
      <ListSettingsPendingSheet
        title={title}
        isError
        isFetching={isFetching}
        isSuccess={false}
        onRetry={() => void refetch()}
        onDone={() => {
          router.back();
        }}
      />
    );
  }
  if (!membershipsSettled || memberships === undefined) {
    return (
      <ListSettingsPendingSheet
        title={title}
        isError={false}
        isFetching={isFetching}
        isSuccess={false}
        onRetry={() => void refetch()}
        onDone={() => {
          router.back();
        }}
      />
    );
  }
  if (!organization) {
    return (
      <ListSettingsPendingSheet
        title={title}
        denied
        isError={false}
        isFetching={isFetching}
        isSuccess={false}
        onRetry={() => void refetch()}
        onDone={() => {
          router.back();
        }}
      />
    );
  }
  return (
    <ListSettingsContent
      listId={listId}
      organizationId={organization.organizationId}
      eyebrow={organization.organizationName}
      afterCreate={afterCreate}
    />
  );
}

/**
 * The list's name, emoji and session defaults, as a formSheet route so the
 * repository, mode and model pickers can stack above it. Without a `listId`
 * it creates a list in `organizationId`'s context, after validating that scope
 * against the caller's memberships.
 */
export function TodoListSettingsSheet({
  listId,
  organizationId,
  organizationIdInvalid = false,
  afterCreate = 'open',
}: Readonly<{
  listId: string | null;
  organizationId: string | null;
  /** True when the route received a malformed repeated or empty organizationId param. */
  organizationIdInvalid?: boolean;
  afterCreate?: 'open' | 'back';
}>) {
  const router = useRouter();
  const { t } = useTranslation();
  if (organizationIdInvalid) {
    return (
      <ListSettingsPendingSheet
        title={listId === null ? t('todos.lists.newList') : t('todos.listSettings.title')}
        denied
        isError={false}
        isFetching={false}
        isSuccess={false}
        onRetry={() => undefined}
        onDone={() => {
          router.back();
        }}
      />
    );
  }
  if (organizationId === null) {
    return (
      <ListSettingsContent
        listId={listId}
        organizationId={null}
        eyebrow={t('common.personal')}
        afterCreate={afterCreate}
      />
    );
  }
  return (
    <OrganizationListSettingsGate
      listId={listId}
      organizationId={organizationId}
      afterCreate={afterCreate}
    />
  );
}
