/* eslint-disable max-lines -- the connected pager, filter sheet and body states share one screen contract */
import { REQUEST_LOGS_LIMIT } from '@kilocode/app-shared/organizations';
import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View, type ViewStyle } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { RequestLogRow } from '@/components/organization/request-log-row';
import { canStepOlderTo, WINDOW_MS } from '@/components/organization/request-log-window';
import { RequestLogsSkeleton } from '@/components/organization/request-logs-skeleton';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import {
  DirectionalArrowLeft,
  DirectionalArrowRight,
  DirectionalLogs,
} from '@/components/ui/directional-icons';
import { FormField } from '@/components/ui/form-field';
import { SlidersHorizontal } from '@/components/ui/icons';
import { RefreshControl } from '@/components/ui/refresh-control';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateBidiText } from '@/lib/bidi';
import { formatClockTime, formatDate } from '@/lib/format';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import {
  type PersonalRequestLogAutoModel,
  type PersonalRequestLogEntry,
  type PersonalRequestLogFilterState,
  type PersonalRequestLogQueryFilters,
  type PersonalRequestLogSubtask,
  type PersonalRequestLogTaskType,
  usePersonalRequestLogs,
} from '@/lib/hooks/use-personal-request-logs';
import { useMutedDisabledInk, useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  classifyReadFailureKind,
  type ReadFailureKind,
  readFailureKindIsRetryable,
  readFailureKindVariant,
} from '@/lib/query/read-failure-variant';
import { useDetailScreenBottomPadding, useSideInsetStyle } from '@/lib/screen-insets';
import { cn } from '@/lib/utils';

import { humanizeDimension } from './usage-format';

const listStyle = { flex: 1 } satisfies ViewStyle;

const ListTopPad = () => <View className="pt-3" />;

const WINDOW_DATE = { weekday: 'short', month: 'short', day: 'numeric' } as const;

const RowSeparator = () => <View className="h-3" />;

const INITIAL_FILTERS: PersonalRequestLogFilterState = {
  modelPrefix: '',
  projectId: '',
  autoModel: undefined,
  taskType: undefined,
  subtask: undefined,
};

const AUTO_MODEL_OPTIONS = [
  { value: KILO_AUTO_MODEL_TIERS.efficient.id, labelKey: 'models.auto.efficient' },
  { value: KILO_AUTO_MODEL_TIERS.frontier.id, labelKey: 'models.auto.frontier' },
] as const satisfies readonly { value: PersonalRequestLogAutoModel; labelKey: string }[];

const TASK_SUBTASK_OPTIONS = {
  implementation: ['feature_development', 'code_generation', 'test_creation'],
  debugging: ['bug_fixing', 'test_repair', 'root_cause_analysis'],
  refactoring: ['code_cleanup', 'architecture_improvement', 'migration'],
  planning_design: ['architecture_design', 'technical_planning', 'system_design'],
  investigation: ['repo_exploration', 'codebase_understanding', 'external_research'],
  agentic_execution: ['tool_usage', 'terminal_operations', 'multi_step_execution'],
} as const satisfies Record<PersonalRequestLogTaskType, readonly PersonalRequestLogSubtask[]>;

const TASK_TYPE_OPTIONS = Object.keys(
  TASK_SUBTASK_OPTIONS
) as readonly PersonalRequestLogTaskType[];

const SUBTASK_TYPE_OPTIONS = Object.values(
  TASK_SUBTASK_OPTIONS
).flat() as readonly PersonalRequestLogSubtask[];

/**
 * The body one window paints. A window keeps the rows it already holds while a
 * refetch runs, so only a window with no data at all reads as loading or as a
 * failure; every outcome that leaves no rows to show names its own recovery.
 */
type RequestLogsBody =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'list'; rows: readonly PersonalRequestLogEntry[]; truncated: boolean }>
  | Readonly<{ kind: 'empty' }>
  | Readonly<{ kind: 'failure'; failure: ReadFailureKind }>;

function requestLogsBody(
  rows: readonly PersonalRequestLogEntry[] | undefined,
  error: unknown
): RequestLogsBody {
  if (rows !== undefined) {
    return rows.length === 0
      ? { kind: 'empty' }
      : { kind: 'list', rows, truncated: rows.length >= REQUEST_LOGS_LIMIT };
  }
  if (error === null || error === undefined) {
    return { kind: 'loading' };
  }
  return {
    kind: 'failure',
    failure: classifyReadFailureKind({ errors: [error], isPaused: false, connectivity: 'unknown' }),
  };
}

function hasActiveFilters(filters: PersonalRequestLogFilterState): boolean {
  return (
    filters.modelPrefix.length > 0 ||
    filters.projectId.length > 0 ||
    filters.autoModel !== undefined ||
    filters.taskType !== undefined ||
    filters.subtask !== undefined
  );
}

type FilterOption<T extends string> = Readonly<{ value: T | undefined; label: string }>;

function FilterOptionGroup<T extends string>({
  label,
  options,
  value,
  onChange,
  testIDPrefix,
}: Readonly<{
  label: string;
  options: readonly FilterOption<T>[];
  value: T | undefined;
  onChange: (value: T | undefined) => void;
  testIDPrefix: string;
}>) {
  return (
    <View className="gap-2">
      <Text className="text-sm font-medium text-foreground">{label}</Text>
      <View className="flex-row flex-wrap gap-2">
        {options.map(option => {
          const selected = option.value === value;
          return (
            <Button
              key={option.value ?? 'all'}
              variant={selected ? 'secondary' : 'outline'}
              size="sm"
              accessibilityState={{ selected }}
              testID={`${testIDPrefix}-${option.value ?? 'all'}`}
              onPress={() => {
                onChange(option.value);
              }}
            >
              <Text>{option.label}</Text>
            </Button>
          );
        })}
      </View>
    </View>
  );
}

type RequestLogsFilterSheetProps = Readonly<{
  visible: boolean;
  filters: PersonalRequestLogFilterState;
  onClose: () => void;
  onApply: (filters: PersonalRequestLogFilterState) => void;
}>;

function RequestLogsFilterSheet({
  visible,
  filters,
  onClose,
  onApply,
}: RequestLogsFilterSheetProps) {
  const { t } = useTranslation();
  const bottomPadding = useDetailScreenBottomPadding();
  const modelPrefixRef = useRef(filters.modelPrefix);
  const projectIdRef = useRef(filters.projectId);
  const wasVisible = useRef(false);
  const [fieldSession, setFieldSession] = useState(0);
  const [draft, setDraft] = useState<
    Readonly<{
      autoModel: PersonalRequestLogAutoModel | undefined;
      taskType: PersonalRequestLogTaskType | undefined;
      subtask: PersonalRequestLogSubtask | undefined;
    }>
  >({
    autoModel: filters.autoModel,
    taskType: filters.taskType,
    subtask: filters.subtask,
  });

  // Seed each opening from the active filters, and remount the uncontrolled
  // text fields so they carry those values without controlling the input.
  useEffect(() => {
    if (visible && !wasVisible.current) {
      modelPrefixRef.current = filters.modelPrefix;
      projectIdRef.current = filters.projectId;
      setDraft({
        autoModel: filters.autoModel,
        taskType: filters.taskType,
        subtask: filters.subtask,
      });
      setFieldSession(current => current + 1);
    }
    wasVisible.current = visible;
  }, [filters, visible]);

  const autoModelOptions: readonly FilterOption<PersonalRequestLogAutoModel>[] = [
    { value: undefined, label: t('common.allModels') },
    ...AUTO_MODEL_OPTIONS.map(option => ({
      value: option.value,
      label: t(option.labelKey),
    })),
  ];
  const taskTypeOptions: readonly FilterOption<PersonalRequestLogTaskType>[] = [
    { value: undefined, label: t('personalRequestLogs.allTaskTypes') },
    ...TASK_TYPE_OPTIONS.map(value => ({
      value,
      label: humanizeDimension(value, i18n.language),
    })),
  ];
  const subtaskOptions: readonly FilterOption<PersonalRequestLogSubtask>[] = [
    { value: undefined, label: t('personalRequestLogs.allSubtasks') },
    ...SUBTASK_TYPE_OPTIONS.map(value => ({
      value,
      label: humanizeDimension(value, i18n.language),
    })),
  ];

  return (
    <Sheet visible={visible} onClose={onClose} dismissGestures={false} snapPoints={['100%']}>
      <View className="flex-1">
        <SheetHeader
          title={t('personalRequestLogs.filtersTitle')}
          onDone={() => {
            onApply({
              modelPrefix: modelPrefixRef.current.trim(),
              projectId: projectIdRef.current.trim(),
              autoModel: draft.autoModel,
              taskType: draft.taskType,
              subtask: draft.subtask,
            });
          }}
          doneLabel={t('common.apply')}
          onCancel={onClose}
          topInset="ios-page-sheet"
        />
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          contentContainerStyle={{ paddingBottom: bottomPadding }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          <FormField
            key={`model-${fieldSession}`}
            label={t('personalRequestLogs.modelPrefix')}
            defaultValue={filters.modelPrefix}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={200}
            testID="request-logs-model-prefix"
            onChangeText={value => {
              modelPrefixRef.current = value;
            }}
          />
          <FormField
            key={`project-${fieldSession}`}
            label={t('personalRequestLogs.projectId')}
            defaultValue={filters.projectId}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={256}
            testID="request-logs-project-id"
            onChangeText={value => {
              projectIdRef.current = value;
            }}
          />
          <FilterOptionGroup
            label={t('personalRequestLogs.autoModel')}
            options={autoModelOptions}
            value={draft.autoModel}
            onChange={value => {
              setDraft(current => ({ ...current, autoModel: value }));
            }}
            testIDPrefix="request-logs-auto-model"
          />
          <FilterOptionGroup
            label={t('personalRequestLogs.taskType')}
            options={taskTypeOptions}
            value={draft.taskType}
            onChange={value => {
              setDraft(current => ({ ...current, taskType: value }));
            }}
            testIDPrefix="request-logs-task-type"
          />
          <FilterOptionGroup
            label={t('agentChat.partRenderer.subtask')}
            options={subtaskOptions}
            value={draft.subtask}
            onChange={value => {
              setDraft(current => ({ ...current, subtask: value }));
            }}
            testIDPrefix="request-logs-subtask"
          />
        </ScrollView>
      </View>
    </Sheet>
  );
}

type PersonalRequestLogsViewProps = Readonly<{
  anchorMs: number;
  windowEndMs: number;
  onStepOlder: () => void;
  onStepNewer: () => void;
  filters: PersonalRequestLogFilterState;
  onApplyFilters: (filters: PersonalRequestLogFilterState) => void;
  rows: readonly PersonalRequestLogEntry[] | undefined;
  error: unknown;
  isFetching: boolean;
  refetch: () => Promise<{ isError: boolean }>;
  initialFiltersOpen?: boolean;
}>;

/**
 * Presentational personal request-log screen. The connected screen feeds it
 * the live window, while the development fixture renders the same states from
 * fixed data.
 */
export function PersonalRequestLogsView({
  anchorMs,
  windowEndMs,
  onStepOlder,
  onStepNewer,
  filters,
  onApplyFilters,
  rows,
  error,
  isFetching,
  refetch,
  initialFiltersOpen = false,
}: PersonalRequestLogsViewProps) {
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();
  const paddingBottom = useDetailScreenBottomPadding();
  const colors = useThemeColors();
  const mutedDisabledInk = useMutedDisabledInk();
  const body = requestLogsBody(rows, error);
  const [refreshing, onRefresh] = useManualRefresh(refetch, t('common.couldNotRefresh'));
  const [filtersOpen, setFiltersOpen] = useState(initialFiltersOpen);
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<PersonalRequestLogEntry>) => (
      <RequestLogRow entry={item} showUser={false} />
    ),
    []
  );

  const windowStart = new Date(windowEndMs - WINDOW_MS);
  const windowEnd = new Date(windowEndMs);
  const canStepOlder = canStepOlderTo(windowEndMs - WINDOW_MS, anchorMs);
  const canStepNewer = windowEndMs < anchorMs;
  const filtered = hasActiveFilters(filters);
  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;

  const renderBody = (current: RequestLogsBody): ReactNode => {
    switch (current.kind) {
      case 'loading': {
        return <RequestLogsSkeleton />;
      }
      case 'failure': {
        const { failure } = current;
        return (
          <QueryError
            placement="top"
            inset="gutter"
            variant={readFailureKindVariant(failure)}
            message={
              failure === 'retryable' || failure === 'terminal'
                ? t('organization.requestLogs.loadError')
                : undefined
            }
            onRetry={readFailureKindIsRetryable(failure) ? () => void refetch() : undefined}
            isRetrying={isFetching}
          />
        );
      }
      case 'empty': {
        let description = t('organization.requestLogs.emptyBoundDescription');
        if (filtered) {
          description = t('personalRequestLogs.emptyFilteredDescription');
        } else if (canStepOlder) {
          description = t('organization.requestLogs.emptyDescription');
        }
        return (
          <EmptyState
            placement="top"
            inset="gutter"
            icon={DirectionalLogs}
            title={
              filtered
                ? t('personalRequestLogs.emptyFilteredTitle')
                : t('organization.requestLogs.emptyTitle')
            }
            description={description}
          />
        );
      }
      case 'list': {
        return (
          <FlashList
            style={listStyle}
            data={current.rows}
            keyExtractor={item => item.id}
            renderItem={renderItem}
            getItemType={() => 'requestLog'}
            ItemSeparatorComponent={RowSeparator}
            ListHeaderComponent={<ListTopPad />}
            refreshControl={refreshControl}
            ListFooterComponent={
              <View className="pt-3">
                {current.truncated ? (
                  <Text variant="caption" className="px-4 text-center">
                    {t('organization.requestLogs.truncated')}
                  </Text>
                ) : null}
                <View style={{ height: paddingBottom }} pointerEvents="none" />
              </View>
            }
          />
        );
      }
      default: {
        const _exhaustive: never = current;
        return _exhaustive;
      }
    }
  };

  const bodyPulls = body.kind === 'empty' || body.kind === 'failure';
  const bodyContent = renderBody(body);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.requestLogs')} />
      <View style={sideInsetStyle}>
        <View className="gap-2 px-4 pt-3">
          <View className="gap-0.5">
            <Text className="text-sm font-medium text-foreground">
              {formatDate(windowStart, i18n.language, WINDOW_DATE)}
            </Text>
            <Text variant="caption" className="tabular-nums">
              {t('common.timeRange', {
                start: isolateBidiText(formatClockTime(windowStart, i18n.language)),
                end: isolateBidiText(formatClockTime(windowEnd, i18n.language)),
              })}
            </Text>
          </View>
          <View className="flex-row gap-2">
            <Button
              variant="outline"
              size="sm"
              className={cn('flex-1', !canStepOlder && 'bg-muted opacity-100')}
              disabled={!canStepOlder}
              onPress={onStepOlder}
              accessibilityLabel={t('organization.requestLogs.older')}
            >
              <DirectionalArrowLeft
                size={16}
                color={canStepOlder ? colors.foreground : mutedDisabledInk}
              />
              <Text className={canStepOlder ? undefined : 'text-muted-foreground'}>
                {t('organization.requestLogs.older')}
              </Text>
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={cn('flex-1', !canStepNewer && 'bg-muted opacity-100')}
              disabled={!canStepNewer}
              onPress={onStepNewer}
              accessibilityLabel={t('organization.requestLogs.newer')}
            >
              <Text className={canStepNewer ? undefined : 'text-muted-foreground'}>
                {t('organization.requestLogs.newer')}
              </Text>
              <DirectionalArrowRight
                size={16}
                color={canStepNewer ? colors.foreground : mutedDisabledInk}
              />
            </Button>
          </View>
          <Button
            variant="outline"
            size="sm"
            className="flex-1"
            onPress={() => {
              setFiltersOpen(true);
            }}
            accessibilityLabel={t('personalRequestLogs.filters')}
            testID="request-logs-open-filters"
          >
            <SlidersHorizontal size={16} color={colors.foreground} />
            <Text>{t('personalRequestLogs.filters')}</Text>
          </Button>
        </View>
      </View>
      {bodyPulls ? (
        <DetailScreenScrollView
          className="flex-1"
          contentContainerClassName="flex-grow"
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}
        >
          {bodyContent}
        </DetailScreenScrollView>
      ) : (
        <View className="flex-1" style={sideInsetStyle}>
          {bodyContent}
        </View>
      )}
      <RequestLogsFilterSheet
        visible={filtersOpen}
        filters={filters}
        onClose={() => {
          setFiltersOpen(false);
        }}
        onApply={next => {
          onApplyFilters(next);
          setFiltersOpen(false);
        }}
      />
    </View>
  );
}

/** The signed-in user's personal gateway request logs outside any organization. */
export function PersonalRequestLogsScreen() {
  const [anchorMs] = useState(() => Date.now());
  const [windowEndMs, setWindowEndMs] = useState(anchorMs);
  const [filters, setFilters] = useState<PersonalRequestLogFilterState>(INITIAL_FILTERS);
  const queryFilters: PersonalRequestLogQueryFilters = {
    startTime: new Date(windowEndMs).toISOString(),
    ...(filters.modelPrefix ? { modelPrefix: filters.modelPrefix } : {}),
    ...(filters.projectId ? { projectId: filters.projectId } : {}),
    ...(filters.autoModel ? { autoModel: filters.autoModel } : {}),
    ...(filters.taskType ? { taskType: filters.taskType } : {}),
    ...(filters.subtask ? { subtask: filters.subtask } : {}),
  };
  const logs = usePersonalRequestLogs(queryFilters);
  return (
    <PersonalRequestLogsView
      anchorMs={anchorMs}
      windowEndMs={windowEndMs}
      onStepOlder={() => {
        setWindowEndMs(current => current - WINDOW_MS);
      }}
      onStepNewer={() => {
        setWindowEndMs(current => Math.min(current + WINDOW_MS, anchorMs));
      }}
      filters={filters}
      onApplyFilters={setFilters}
      rows={logs.data}
      error={logs.error}
      isFetching={logs.isFetching}
      refetch={logs.refetch}
    />
  );
}
