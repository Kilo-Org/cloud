/* eslint-disable max-lines -- the sheet owns its form draft, member lookup states and clear action */
import { LinearGradient } from 'expo-linear-gradient';
import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { I18nManager, Platform, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FilterChip } from '@/components/ui/filter-chip';
import { FormField } from '@/components/ui/form-field';
import { Users } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { tabEntryA11y } from '@/lib/a11y/tab-entry';
import { useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { type OrgRequestLogFilters } from '@/lib/hooks/use-org-billing-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  classifyReadFailureKind,
  readFailureKindIsRetryable,
  readFailureKindVariant,
} from '@/lib/query/read-failure-variant';
import { resolveAlphaColor } from '@/lib/theme-color';
import { cn } from '@/lib/utils';

import {
  REQUEST_LOG_AUTO_MODEL_OPTIONS,
  REQUEST_LOG_SUBTASK_OPTIONS,
  REQUEST_LOG_TASK_TYPE_OPTIONS,
  REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH,
  REQUEST_LOGS_PROJECT_ID_MAX_LENGTH,
  type RequestLogFilterValidation,
  type RequestLogMember,
  requestLogMemberOptions,
  toRequestLogQueryFilters,
  validateRequestLogFilters,
} from './request-log-filters';

const SKELETON_ROWS = [0, 1, 2] as const;

/** The bottom fade that softens the scroll viewport's cut line on compact windows. */
const SHEET_SCROLL_FADE_CONTAINER_STYLE = {
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: 0,
  height: 20,
} as const;
const SHEET_SCROLL_FADE_FILL = { flex: 1 } as const;

type RequestLogMembersState = Readonly<{
  members: readonly RequestLogMember[] | undefined;
  isPending: boolean;
  error: unknown;
  isFetching: boolean;
  refetch: () => void;
}>;

type RequestLogFiltersSheetViewProps = Readonly<{
  visible: boolean;
  filters: OrgRequestLogFilters;
  members: RequestLogMembersState;
  onApply: (filters: OrgRequestLogFilters) => void;
  onClose: () => void;
}>;

type DraftSelection = Pick<OrgRequestLogFilters, 'userId' | 'autoModel' | 'taskType' | 'subtask'>;

function selectionFromFilters(filters: OrgRequestLogFilters): DraftSelection {
  return {
    userId: filters.userId,
    autoModel: filters.autoModel,
    taskType: filters.taskType,
    subtask: filters.subtask,
  };
}

type OptionChipsProps<T extends string> = Readonly<{
  label: string;
  allLabel: string;
  options: readonly { readonly value: T; readonly label: string }[];
  value: T | undefined;
  onChange: (value: T | undefined) => void;
}>;

function OptionChips<T extends string>({
  label,
  allLabel,
  options,
  value,
  onChange,
}: OptionChipsProps<T>) {
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const rowWidth = useRef(0);
  const contentWidth = useRef(0);
  // iOS anchors a horizontal scroller's content to the physical left edge, so
  // a strip wider than its box hides its start chip past the box in a
  // right-to-left interface. Once the content has a size the strip moves itself
  // to the interface's start edge; a strip that fits, and every left-to-right
  // cell, is left untouched.
  const alignToStartEdge = useCallback(() => {
    if (Platform.OS !== 'ios' || !I18nManager.isRTL) {
      return;
    }
    const offset = contentWidth.current - rowWidth.current;
    if (offset > 0) {
      scroller.current?.scrollTo({ x: offset, animated: false });
    }
  }, []);
  return (
    <Section label={label}>
      <ScrollView
        ref={scroller}
        horizontal
        showsHorizontalScrollIndicator={false}
        className="-mx-4 grow-0"
        contentContainerClassName="items-center gap-2 px-4"
        accessibilityRole="tablist"
        accessibilityLabel={label}
        onLayout={event => {
          rowWidth.current = event.nativeEvent.layout.width;
          alignToStartEdge();
        }}
        onContentSizeChange={width => {
          contentWidth.current = width;
          alignToStartEdge();
        }}
      >
        <FilterChip
          {...tabEntryA11y({ selected: value === undefined })}
          selected={value === undefined}
          label={allLabel}
          onPress={() => {
            onChange(undefined);
          }}
        />
        {options.map(option => {
          const selected = value === option.value;
          return (
            <FilterChip
              key={option.value}
              {...tabEntryA11y({ selected })}
              selected={selected}
              label={option.label}
              onPress={() => {
                onChange(option.value);
              }}
            />
          );
        })}
      </ScrollView>
    </Section>
  );
}

/**
 * The filter sheet's visual surface and member-loading states. Kept separate
 * from the connected wrapper so the design-gate fixture renders the same sheet
 * against fixed member states instead of a live backend.
 */
export function RequestLogFiltersSheetView({
  visible,
  filters,
  members,
  onApply,
  onClose,
}: RequestLogFiltersSheetViewProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const colors = useThemeColors();
  const [presented, setPresented] = useState(visible);
  const [selection, setSelection] = useState<DraftSelection>(() => selectionFromFilters(filters));
  const [errors, setErrors] = useState<RequestLogFilterValidation>({});
  const [formKey, setFormKey] = useState(0);
  const modelPrefixRef = useRef(filters.modelPrefix ?? '');
  const projectIdRef = useRef(filters.projectId ?? '');
  const wasVisible = useRef(visible);

  useEffect(() => {
    if (visible) {
      setPresented(true);
      if (!wasVisible.current) {
        modelPrefixRef.current = filters.modelPrefix ?? '';
        projectIdRef.current = filters.projectId ?? '';
        setSelection(selectionFromFilters(filters));
        setErrors({});
        setFormKey(key => key + 1);
      }
    }
    wasVisible.current = visible;
  }, [visible, filters]);

  const memberOptions = useMemo(() => {
    const options = requestLogMemberOptions(members.members);
    const selectedId = selection.userId;
    if (selectedId === undefined || options.some(option => option.id === selectedId)) {
      return options;
    }
    return [...options, { id: selectedId, label: selectedId }];
  }, [members.members, selection.userId]);

  const memberFailure =
    members.error === null || members.error === undefined
      ? null
      : classifyReadFailureKind({
          errors: [members.error],
          isPaused: false,
          connectivity: 'unknown',
        });

  let modelPrefixError: string | undefined = undefined;
  if (errors.modelPrefix === 'tooLong') {
    modelPrefixError = t('organization.requestLogs.filters.modelPrefixTooLong', {
      max: REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH,
    });
  }
  let projectIdError: string | undefined = undefined;
  if (errors.projectId === 'tooLong') {
    projectIdError = t('organization.requestLogs.filters.projectIdTooLong', {
      max: REQUEST_LOGS_PROJECT_ID_MAX_LENGTH,
    });
  } else if (errors.projectId === 'invalid') {
    projectIdError = t('organization.requestLogs.filters.projectIdInvalid');
  }

  const clearDraft = () => {
    modelPrefixRef.current = '';
    projectIdRef.current = '';
    setSelection({});
    setErrors({});
    setFormKey(key => key + 1);
  };

  const apply = () => {
    const candidate: OrgRequestLogFilters = {
      ...selection,
      modelPrefix: modelPrefixRef.current,
      projectId: projectIdRef.current,
    };
    const nextErrors = validateRequestLogFilters(candidate);
    setErrors(nextErrors);
    if (nextErrors.modelPrefix !== undefined || nextErrors.projectId !== undefined) {
      return;
    }
    onApply(toRequestLogQueryFilters(candidate));
  };

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      onDismiss={() => {
        setPresented(false);
      }}
      showHandle={false}
      dismissGestures={false}
    >
      {presented ? (
        <View>
          <SheetHeader
            title={t('organization.requestLogs.filters.title')}
            onDone={apply}
            onCancel={onClose}
            topInset="never"
            padTopToBody
            surfaceClassName="bg-card"
          />
          <View>
            <ScrollView
              className="max-h-136"
              contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-8')}
              automaticallyAdjustKeyboardInsets
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              <Section label={t('agentChat.messageDetails.roleUser')}>
                {renderMemberSection({
                  members,
                  memberFailure,
                  memberOptions,
                  selection,
                  setSelection,
                  t,
                })}
              </Section>
              <FormField
                key={`model-prefix-${formKey}`}
                label={t('organization.requestLogs.filters.modelPrefix')}
                defaultValue={modelPrefixRef.current}
                placeholder={t('organization.requestLogs.filters.modelPrefixPlaceholder')}
                error={modelPrefixError}
                maxLength={REQUEST_LOGS_MODEL_PREFIX_MAX_LENGTH}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                onChangeText={value => {
                  modelPrefixRef.current = value;
                  if (errors.modelPrefix !== undefined) {
                    setErrors(current => ({ ...current, modelPrefix: undefined }));
                  }
                }}
              />
              <FormField
                key={`project-id-${formKey}`}
                label={t('organization.requestLogs.filters.projectId')}
                defaultValue={projectIdRef.current}
                error={projectIdError}
                maxLength={REQUEST_LOGS_PROJECT_ID_MAX_LENGTH}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                onChangeText={value => {
                  projectIdRef.current = value;
                  if (errors.projectId !== undefined) {
                    setErrors(current => ({ ...current, projectId: undefined }));
                  }
                }}
              />
              <OptionChips
                label={t('organization.requestLogs.filters.autoModel')}
                allLabel={t('common.allModels')}
                options={REQUEST_LOG_AUTO_MODEL_OPTIONS.map(option => ({
                  value: option.value,
                  label: t(option.labelKey),
                }))}
                value={selection.autoModel}
                onChange={autoModel => {
                  setSelection(current => ({ ...current, autoModel }));
                }}
              />
              <OptionChips
                label={t('organization.requestLogs.filters.taskType')}
                allLabel={t('organization.requestLogs.filters.allTaskTypes')}
                options={REQUEST_LOG_TASK_TYPE_OPTIONS.map(option => ({
                  value: option.value,
                  label: t(option.labelKey),
                }))}
                value={selection.taskType}
                onChange={taskType => {
                  setSelection(current => ({ ...current, taskType }));
                }}
              />
              <OptionChips
                label={t('organization.requestLogs.filters.subtask')}
                allLabel={t('organization.requestLogs.filters.allSubtasks')}
                options={REQUEST_LOG_SUBTASK_OPTIONS.map(option => ({
                  value: option.value,
                  label: t(option.labelKey),
                }))}
                value={selection.subtask}
                onChange={subtask => {
                  setSelection(current => ({ ...current, subtask }));
                }}
              />
              <Button
                variant="ghost"
                size="sm"
                className="self-start"
                testID="request-logs-sheet-clear-filters"
                onPress={clearDraft}
              >
                <Text>{t('common.clearFilters')}</Text>
              </Button>
            </ScrollView>
            <View pointerEvents="none" style={SHEET_SCROLL_FADE_CONTAINER_STYLE}>
              <LinearGradient
                // Transparent above and the card's own colour at the cut edge,
                // so a compact viewport's partial row fades into the sheet
                // instead of ending on a hard slice.
                colors={[resolveAlphaColor(colors.card, 0), resolveAlphaColor(colors.card, 1)]}
                start={{ x: 0.5, y: 0 }}
                end={{ x: 0.5, y: 1 }}
                style={SHEET_SCROLL_FADE_FILL}
              />
            </View>
          </View>
          <View style={{ height: insets.bottom }} />
        </View>
      ) : null}
    </Sheet>
  );
}

type Translate = ReturnType<typeof useTranslation>['t'];

type MemberSectionProps = Readonly<{
  members: RequestLogMembersState;
  memberFailure: ReturnType<typeof classifyReadFailureKind> | null;
  memberOptions: readonly { readonly id: string; readonly label: string }[];
  selection: DraftSelection;
  setSelection: (update: (current: DraftSelection) => DraftSelection) => void;
  t: Translate;
}>;

function renderMemberSection({
  members,
  memberFailure,
  memberOptions,
  selection,
  setSelection,
  t,
}: MemberSectionProps) {
  if (members.isPending) {
    return (
      <RowGroup>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} />
        ))}
      </RowGroup>
    );
  }
  if (memberFailure !== null) {
    return (
      <QueryError
        variant={readFailureKindVariant(memberFailure)}
        onRetry={
          readFailureKindIsRetryable(memberFailure)
            ? () => {
                members.refetch();
              }
            : undefined
        }
        isRetrying={members.isFetching}
        placement="top"
        compact
      />
    );
  }
  if (memberOptions.length === 0) {
    return (
      <EmptyState
        icon={Users}
        title={t('organization.requestLogs.filters.emptyMembers')}
        placement="top"
        compact
      />
    );
  }
  return (
    <RowGroup>
      <ChoiceRow
        label={t('organization.requestLogs.filters.allUsers')}
        selected={selection.userId === undefined}
        onPress={() => {
          setSelection(current => ({ ...current, userId: undefined }));
        }}
      />
      {memberOptions.map(member => (
        <ChoiceRow
          key={member.id}
          label={member.label}
          selected={selection.userId === member.id}
          onPress={() => {
            setSelection(current => ({ ...current, userId: member.id }));
          }}
        />
      ))}
    </RowGroup>
  );
}

export function RequestLogFiltersSheet({
  visible,
  organizationId,
  filters,
  onApply,
  onClose,
}: Readonly<{
  visible: boolean;
  organizationId: string;
  filters: OrgRequestLogFilters;
  onApply: (filters: OrgRequestLogFilters) => void;
  onClose: () => void;
}>) {
  const organizationWithMembers = useOrgWithMembers(visible ? organizationId : null);
  const { refetch } = organizationWithMembers;
  const membersData = organizationWithMembers.data?.members;
  const membersError = organizationWithMembers.error;
  const membersFetching = organizationWithMembers.isFetching;
  const membersPending = organizationWithMembers.isPending;
  const members = useMemo<RequestLogMembersState>(
    () => ({
      members: membersData,
      isPending: membersPending,
      error: membersError,
      isFetching: membersFetching,
      refetch: () => {
        void refetch();
      },
    }),
    [membersData, membersError, membersFetching, membersPending, refetch]
  );
  return (
    <RequestLogFiltersSheetView
      visible={visible}
      filters={filters}
      members={members}
      onApply={onApply}
      onClose={onClose}
    />
  );
}
