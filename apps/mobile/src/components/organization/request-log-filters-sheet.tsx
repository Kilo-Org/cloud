/* eslint-disable max-lines -- one sheet owns its three sub-views and the member lookup's four states */
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FilterChip } from '@/components/ui/filter-chip';
import { FormField } from '@/components/ui/form-field';
import { SearchX, Users } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SearchField } from '@/components/ui/search-field';
import { Section } from '@/components/ui/section';
import { Sheet } from '@/components/ui/sheet';
import { foldForSearch } from '@/i18n/fold-for-search';
import { isolateLtrBidiText } from '@/lib/bidi';
import { useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  classifyReadFailureKind,
  type ReadFailureKind,
  readFailureKindIsRetryable,
  readFailureKindVariant,
} from '@/lib/query/read-failure-variant';

import {
  AUTO_MODEL_OPTIONS,
  buildOrgRequestLogMemberOptions,
  ORG_REQUEST_LOG_MODEL_PREFIX_MAX_LENGTH,
  ORG_REQUEST_LOG_PROJECT_ID_MAX_LENGTH,
  type OrgRequestLogFilters,
  type OrgRequestLogMember,
  sanitizeOrgRequestLogFilters,
  SUBTASK_OPTIONS,
  TASK_TYPE_OPTIONS,
} from './request-log-filters';

const FILTERS_SHEET_MAX_WINDOW_FRACTION = 0.8;
const SHEET_CHROME_HEIGHT = 96;
const SHEET_BOTTOM_GAP = 24;
const SKELETON_ROWS = [0, 1, 2, 3, 4] as const;
const MODEL_PREFIX_EXAMPLE = 'anthropic/';

/** Keeps the example prefix left-to-right when the catalog sentence is RTL. */
function isolateModelPrefixExample(text: string): string {
  return text.replace(MODEL_PREFIX_EXAMPLE, isolateLtrBidiText(MODEL_PREFIX_EXAMPLE));
}

type RequestLogFiltersSubview =
  | Readonly<{ kind: 'main' }>
  | Readonly<{ kind: 'member'; search: string }>
  | Readonly<{ kind: 'subtask'; search: string }>;

export type RequestLogMembersState =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'ready'; members: readonly OrgRequestLogMember[] }>
  | Readonly<{
      kind: 'error';
      failure: ReadFailureKind;
      isRetrying: boolean;
      onRetry: () => void;
    }>;

type RequestLogFiltersSheetViewProps = Readonly<{
  visible: boolean;
  onClose: () => void;
  onApply: (filters: OrgRequestLogFilters) => void;
  filters: OrgRequestLogFilters;
  members: RequestLogMembersState;
  initialSubview?: 'main' | 'member' | 'subtask';
}>;

type RequestLogFiltersSheetProps = Readonly<{
  visible: boolean;
  onClose: () => void;
  organizationId: string;
  filters: OrgRequestLogFilters;
  onApply: (filters: OrgRequestLogFilters) => void;
}>;

type MemberQuery = Readonly<{
  data?: Readonly<{ members: readonly OrgRequestLogMember[] }>;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
  refetch: () => void;
}>;

function initialSubviewFor(kind: 'main' | 'member' | 'subtask'): RequestLogFiltersSubview {
  if (kind === 'member') {
    return { kind: 'member', search: '' };
  }
  if (kind === 'subtask') {
    return { kind: 'subtask', search: '' };
  }
  return { kind: 'main' };
}

function memberStateFromQuery(query: MemberQuery): RequestLogMembersState {
  if (query.data !== undefined) {
    return { kind: 'ready', members: query.data.members };
  }
  if (query.isError || (query.error !== null && query.error !== undefined)) {
    const failure = classifyReadFailureKind({
      errors: [query.error],
      isPaused: false,
      connectivity: 'unknown',
    });
    return {
      kind: 'error',
      failure,
      isRetrying: query.isFetching,
      onRetry: () => {
        query.refetch();
      },
    };
  }
  if (query.isPending) {
    return { kind: 'loading' };
  }
  return { kind: 'ready', members: [] };
}

/**
 * The sheet's visual surface and each member lookup state. Kept separate from
 * the connected wrapper so the design-gate fixture renders the same sheet code
 * against fixed member answers instead of a live backend.
 */
export function RequestLogFiltersSheetView({
  visible,
  onClose,
  onApply,
  filters,
  members,
  initialSubview = 'main',
}: Readonly<RequestLogFiltersSheetViewProps>) {
  const { t } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [presented, setPresented] = useState(visible);
  const [draft, setDraft] = useState<OrgRequestLogFilters>(filters);
  const [subview, setSubview] = useState<RequestLogFiltersSubview>(() =>
    initialSubviewFor(initialSubview)
  );
  // Text fields are uncontrolled (iOS drops keystrokes when state drives
  // `value`), so the refs own the draft text while switching between the main
  // form and the two picker sub-views.
  const modelPrefixRef = useRef(filters.modelPrefix);
  const projectIdRef = useRef(filters.projectId);
  const wasVisibleRef = useRef(false);

  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      setPresented(true);
      setDraft(filters);
      modelPrefixRef.current = filters.modelPrefix;
      projectIdRef.current = filters.projectId;
      setSubview(initialSubviewFor(initialSubview));
    } else if (visible) {
      setPresented(true);
    } else {
      wasVisibleRef.current = false;
    }
    wasVisibleRef.current = visible;
  }, [filters, initialSubview, visible]);

  const activeMemberId = draft.userId;
  const memberOptions = useMemo(
    () =>
      buildOrgRequestLogMemberOptions(
        members.kind === 'ready' ? members.members : undefined,
        activeMemberId
      ),
    [activeMemberId, members]
  );
  const selectedMemberLabel =
    activeMemberId === null
      ? t('organizationGuardrails.applyToAllMembers')
      : (memberOptions.find(option => option.value === activeMemberId)?.label ?? activeMemberId);
  const selectedSubtaskOption = SUBTASK_OPTIONS.find(option => option.value === draft.subtask);
  const selectedSubtaskLabel = selectedSubtaskOption
    ? t(selectedSubtaskOption.labelKey)
    : t('organization.requestLogs.filters.allSubtasks');
  const memberSearchable = members.kind === 'ready' && memberOptions.length > 0;
  const isSubview = subview.kind !== 'main';
  let subviewTitle = t('organization.requestLogs.filters.title');
  if (subview.kind === 'member') {
    subviewTitle = t('organization.members.roles.member');
  } else if (subview.kind === 'subtask') {
    subviewTitle = t('organization.requestLogs.filters.fields.subtask');
  }
  const scrollMaxHeight = Math.max(
    0,
    Math.round(windowHeight * FILTERS_SHEET_MAX_WINDOW_FRACTION) -
      insets.top -
      insets.bottom -
      SHEET_CHROME_HEIGHT
  );
  const memberSearch = subview.kind === 'member' ? subview.search : '';
  const foldedMemberSearch = foldForSearch(memberSearch.trim());
  const visibleMemberOptions =
    foldedMemberSearch === ''
      ? memberOptions
      : memberOptions.filter(option => foldForSearch(option.label).includes(foldedMemberSearch));
  const subtaskSearch = subview.kind === 'subtask' ? subview.search : '';
  const foldedSubtaskSearch = foldForSearch(subtaskSearch.trim());
  const visibleSubtaskOptions =
    foldedSubtaskSearch === ''
      ? SUBTASK_OPTIONS
      : SUBTASK_OPTIONS.filter(option =>
          foldForSearch(t(option.labelKey)).includes(foldedSubtaskSearch)
        );

  function applyDraft() {
    onApply(sanitizeOrgRequestLogFilters(draft));
    onClose();
  }

  function selectMember(userId: string | null) {
    setDraft(current => ({ ...current, userId }));
    setSubview({ kind: 'main' });
  }

  function selectSubtask(subtask: OrgRequestLogFilters['subtask']) {
    setDraft(current => ({ ...current, subtask }));
    setSubview({ kind: 'main' });
  }

  const mainView = (
    <>
      <FormField
        labelRole="section"
        label={t('organization.requestLogs.filters.fields.modelPrefix')}
        testID="org-request-logs-filter-model-prefix"
        defaultValue={modelPrefixRef.current}
        maxLength={ORG_REQUEST_LOG_MODEL_PREFIX_MAX_LENGTH}
        placeholder={isolateModelPrefixExample(
          t('organization.requestLogs.filters.modelPrefixPlaceholder')
        )}
        autoCapitalize="none"
        autoCorrect={false}
        onChangeText={value => {
          modelPrefixRef.current = value;
          setDraft(current => ({ ...current, modelPrefix: value }));
        }}
      />
      <FormField
        labelRole="section"
        label={t('organization.requestLogs.filters.fields.projectId')}
        testID="org-request-logs-filter-project-id"
        defaultValue={projectIdRef.current}
        maxLength={ORG_REQUEST_LOG_PROJECT_ID_MAX_LENGTH}
        placeholder={t('organization.requestLogs.filters.fields.projectId')}
        autoCapitalize="none"
        autoCorrect={false}
        onChangeText={value => {
          projectIdRef.current = value;
          setDraft(current => ({ ...current, projectId: value }));
        }}
      />
      <Section label={t('organization.members.roles.member')}>
        <RowGroup>
          <RowFrame
            testID="org-request-logs-filter-member"
            title={selectedMemberLabel}
            trailing={{ kind: 'chevron' }}
            onPress={() => {
              setSubview({ kind: 'member', search: '' });
            }}
          />
        </RowGroup>
      </Section>
      <Section label={t('organization.requestLogs.filters.fields.autoModel')}>
        <View className="flex-row flex-wrap gap-2">
          <FilterChip
            testID="org-request-logs-filter-auto-all"
            selected={draft.autoModel === null}
            label={t('common.allModels')}
            onPress={() => {
              setDraft(current => ({ ...current, autoModel: null }));
            }}
          />
          {AUTO_MODEL_OPTIONS.map(option => (
            <FilterChip
              key={option.value}
              testID={`org-request-logs-filter-auto-${option.value}`}
              selected={draft.autoModel === option.value}
              label={t(option.labelKey)}
              onPress={() => {
                setDraft(current => ({ ...current, autoModel: option.value }));
              }}
            />
          ))}
        </View>
      </Section>
      <Section label={t('organization.requestLogs.filters.fields.taskType')}>
        <View className="flex-row flex-wrap gap-2">
          <FilterChip
            testID="org-request-logs-filter-task-all"
            selected={draft.taskType === null}
            label={t('organization.requestLogs.filters.allTaskTypes')}
            onPress={() => {
              setDraft(current => ({ ...current, taskType: null }));
            }}
          />
          {TASK_TYPE_OPTIONS.map(option => (
            <FilterChip
              key={option.value}
              testID={`org-request-logs-filter-task-${option.value}`}
              selected={draft.taskType === option.value}
              label={t(option.labelKey)}
              onPress={() => {
                setDraft(current => ({ ...current, taskType: option.value }));
              }}
            />
          ))}
        </View>
      </Section>
      <Section label={t('organization.requestLogs.filters.fields.subtask')}>
        <RowGroup>
          <RowFrame
            testID="org-request-logs-filter-subtask"
            title={selectedSubtaskLabel}
            trailing={{ kind: 'chevron' }}
            onPress={() => {
              setSubview({ kind: 'subtask', search: '' });
            }}
          />
        </RowGroup>
      </Section>
    </>
  );

  let memberBody: ReactNode = null;
  if (members.kind === 'loading') {
    memberBody = (
      <RowGroup>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} />
        ))}
      </RowGroup>
    );
  } else if (members.kind === 'error') {
    const failure = members.failure;
    memberBody = (
      <QueryError
        variant={readFailureKindVariant(failure)}
        placement="top"
        compact
        onRetry={readFailureKindIsRetryable(failure) ? members.onRetry : undefined}
        isRetrying={members.isRetrying}
      />
    );
  } else if (visibleMemberOptions.length === 0) {
    const searching = foldedMemberSearch !== '';
    memberBody = (
      <EmptyState
        icon={searching ? SearchX : Users}
        title={
          searching
            ? t('usage.filters.emptyTitle')
            : t('organization.requestLogs.filters.memberEmptyTitle')
        }
        description={
          searching
            ? t('organization.groups.membersEmpty')
            : t('organization.requestLogs.filters.memberEmptyDescription')
        }
        placement="top"
        compact
      />
    );
  } else {
    memberBody = (
      <RowGroup>
        <ChoiceRow
          testID="org-request-logs-filter-member-all"
          label={t('organizationGuardrails.applyToAllMembers')}
          selected={draft.userId === null}
          onPress={() => {
            selectMember(null);
          }}
        />
        {visibleMemberOptions.map(option => (
          <ChoiceRow
            key={option.value}
            testID={`org-request-logs-filter-member-${option.value}`}
            label={option.label}
            selected={draft.userId === option.value}
            onPress={() => {
              selectMember(option.value);
            }}
          />
        ))}
      </RowGroup>
    );
  }

  const memberView = (
    <View className="gap-3">
      {memberSearchable ? (
        <SearchField
          placeholder={t('organization.groups.searchMembers')}
          hasText={memberSearch !== ''}
          onChangeText={search => {
            setSubview(current =>
              current.kind === 'member' ? { kind: 'member', search } : current
            );
          }}
        />
      ) : null}
      {memberBody}
    </View>
  );

  const subtaskBody: ReactNode =
    visibleSubtaskOptions.length === 0 ? (
      <EmptyState
        icon={SearchX}
        title={t('usage.filters.emptyTitle')}
        description={t('agents.sessionList.tryDifferentSearch')}
        placement="top"
        compact
      />
    ) : (
      <RowGroup>
        <ChoiceRow
          testID="org-request-logs-filter-subtask-all"
          label={t('organization.requestLogs.filters.allSubtasks')}
          selected={draft.subtask === null}
          onPress={() => {
            selectSubtask(null);
          }}
        />
        {visibleSubtaskOptions.map(option => (
          <ChoiceRow
            key={option.value}
            testID={`org-request-logs-filter-subtask-${option.value}`}
            label={t(option.labelKey)}
            selected={draft.subtask === option.value}
            onPress={() => {
              selectSubtask(option.value);
            }}
          />
        ))}
      </RowGroup>
    );

  const subtaskView = (
    <View className="gap-3">
      <SearchField
        placeholder={t('organization.requestLogs.filters.searchSubtasks')}
        hasText={subtaskSearch !== ''}
        onChangeText={search => {
          setSubview(current =>
            current.kind === 'subtask' ? { kind: 'subtask', search } : current
          );
        }}
      />
      {subtaskBody}
    </View>
  );

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      onDismiss={() => {
        setPresented(false);
      }}
      dismissGestures={false}
    >
      {presented ? (
        <>
          <SheetHeader
            title={subviewTitle}
            onDone={applyDraft}
            onCancel={
              isSubview
                ? () => {
                    setSubview({ kind: 'main' });
                  }
                : onClose
            }
            doneLabel={t('common.apply')}
            cancelLabel={isSubview ? t('common.back') : undefined}
            backChevron={isSubview}
            doneHidden={isSubview}
            topInset="never"
            underHandle
            surfaceClassName="bg-card border-t border-border"
          />
          <ScrollView style={{ maxHeight: scrollMaxHeight }} keyboardShouldPersistTaps="handled">
            <View
              testID="org-request-logs-filter-sheet-body"
              className={SCREEN_BODY_CLASS}
              style={{ paddingBottom: insets.bottom + SHEET_BOTTOM_GAP }}
            >
              {subview.kind === 'main' ? mainView : null}
              {subview.kind === 'member' ? memberView : null}
              {subview.kind === 'subtask' ? subtaskView : null}
            </View>
          </ScrollView>
        </>
      ) : null}
    </Sheet>
  );
}

/** Connected filter sheet: reads the member list only while the sheet is open. */
export function RequestLogFiltersSheet({
  visible,
  onClose,
  organizationId,
  filters,
  onApply,
}: Readonly<RequestLogFiltersSheetProps>) {
  const orgWithMembers = useOrgWithMembers(organizationId, visible);
  const members = memberStateFromQuery(orgWithMembers);
  return (
    <RequestLogFiltersSheetView
      visible={visible}
      onClose={onClose}
      filters={filters}
      onApply={onApply}
      members={members}
    />
  );
}
