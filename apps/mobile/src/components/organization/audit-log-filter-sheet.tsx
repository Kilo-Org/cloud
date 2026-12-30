/* eslint-disable max-lines -- the sheet owns its draft, action search and custom date pickers */
import { DateTimePicker } from '@expo/ui/community/datetime-picker';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { SheetScrollView } from '@/components/tab-screen';
import {
  AUDIT_FILTER_ACTIONS,
  auditActionLabel,
  type AuditFilterAction,
} from '@/components/organization/audit-log-action-label';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FilterChip } from '@/components/ui/filter-chip';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { RowGroup, RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { SearchField } from '@/components/ui/search-field';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { foldForSearch } from '@/i18n/fold-for-search';
import { formatDate } from '@/lib/format';
import { REWRITTEN_INPUT_AUTO_CORRECT } from '@/lib/input-suggestions';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  AUDIT_LOG_TIME_PRESETS,
  type AuditLogFilterDraft,
  auditLogFilterDraftError,
  type AuditLogFilters,
  type AuditLogTimePreset,
  type AuditLogTimeRange,
  draftToFilters,
  EMPTY_AUDIT_LOG_FILTERS,
  filtersToDraft,
} from '@/lib/organization/audit-log-filters';

const DATE_OPTIONS = { year: 'numeric', month: 'short', day: 'numeric' } as const;

type AuditLogFilterSheetViewProps = Readonly<{
  visible: boolean;
  filters: AuditLogFilters;
  onApply: (filters: AuditLogFilters) => void;
  onClearAll: () => void;
  onClose: () => void;
}>;

/** The filter sheet's visual surface, shared by the live screen and the design-gate fixture. */
export function AuditLogFilterSheetView({
  visible,
  filters,
  onApply,
  onClearAll,
  onClose,
}: Readonly<AuditLogFilterSheetViewProps>) {
  const { t, i18n } = useTranslation();
  const [draft, setDraft] = useState<AuditLogFilterDraft>(() => filtersToDraft(filters));
  const [actionSearch, setActionSearch] = useState('');
  const [activePicker, setActivePicker] = useState<'start' | 'end' | null>(null);
  const [formEpoch, setFormEpoch] = useState(0);
  const wasVisible = useRef(visible);

  useEffect(() => {
    if (visible && !wasVisible.current) {
      setDraft(filtersToDraft(filters));
      setActionSearch('');
      setActivePicker(null);
      setFormEpoch(current => current + 1);
    }
    wasVisible.current = visible;
  }, [visible, filters]);

  const normalizedActionSearch = foldForSearch(actionSearch.trim());
  const visibleActions = useMemo(
    () =>
      AUDIT_FILTER_ACTIONS.filter(action => {
        if (normalizedActionSearch === '') {
          return true;
        }
        return foldForSearch(auditActionLabel(t, action)).includes(normalizedActionSearch);
      }),
    [normalizedActionSearch, t]
  );

  const draftError = auditLogFilterDraftError(draft);
  const canApply = draftError === null;

  const toggleAction = (action: AuditFilterAction) => {
    setDraft(current => ({
      ...current,
      action: current.action.includes(action)
        ? current.action.filter(item => item !== action)
        : [...current.action, action],
    }));
  };

  const setTimeRange = (timeRange: AuditLogTimeRange) => {
    setActivePicker(null);
    setDraft(current => ({ ...current, timeRange }));
  };

  const setPreset = (preset: AuditLogTimePreset) => {
    setTimeRange(preset);
  };

  const setCustomDate = (which: 'start' | 'end', date: Date) => {
    setDraft(current =>
      which === 'start'
        ? { ...current, customStartDate: date }
        : { ...current, customEndDate: date }
    );
    if (Platform.OS === 'android') {
      setActivePicker(null);
    }
  };

  const handleApply = () => {
    if (!canApply) {
      return;
    }
    onApply(draftToFilters(draft, filters.fuzzySearch, new Date()));
    onClose();
  };

  const handleClearAll = () => {
    setDraft(filtersToDraft(EMPTY_AUDIT_LOG_FILTERS));
    setActionSearch('');
    setActivePicker(null);
    setFormEpoch(current => current + 1);
    onClearAll();
  };

  const startDateValue =
    draft.customStartDate === undefined
      ? t('organization.auditLog.filters.anyDate')
      : formatDate(draft.customStartDate, i18n.language, DATE_OPTIONS);
  const endDateValue =
    draft.customEndDate === undefined
      ? t('organization.auditLog.filters.anyDate')
      : formatDate(draft.customEndDate, i18n.language, DATE_OPTIONS);
  const startDateAccessibilityLabel = `${t('organization.auditLog.filters.startDate')}, ${startDateValue}`;
  const endDateAccessibilityLabel = `${t('organization.auditLog.filters.endDate')}, ${endDateValue}`;

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      dismissGestures={false}
      onRequestDismiss={() => {
        onClose();
        return true;
      }}
    >
      <SheetHeader
        title={t('organization.auditLog.filters.title')}
        onCancel={onClose}
        cancelLabel={t('common.cancel')}
        onDone={handleApply}
        doneLabel={t('common.apply')}
        doneDisabled={!canApply}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <SheetScrollView
        className="flex-1 bg-card"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <View className="gap-2">
          <FormFieldLabel label={t('organization.auditLog.filters.actionLabel')} />
          <SearchField
            placeholder={t('organization.auditLog.filters.actionSearchPlaceholder')}
            hasText={actionSearch !== ''}
            onChangeText={setActionSearch}
            onClear={() => {
              setActionSearch('');
            }}
          />
          {visibleActions.length === 0 ? (
            <Text variant="caption">{t('organization.auditLog.filters.noActions')}</Text>
          ) : (
            <RowGroup>
              {visibleActions.map((action, index) => (
                <RowGroupItem
                  key={action}
                  position={rowGroupPosition({
                    first: index === 0,
                    last: index === visibleActions.length - 1,
                  })}
                >
                  <ChoiceRow
                    label={auditActionLabel(t, action)}
                    selected={draft.action.includes(action)}
                    multi
                    testID={`audit-log-filter-action-${action}`}
                    onPress={() => {
                      toggleAction(action);
                    }}
                  />
                </RowGroupItem>
              ))}
            </RowGroup>
          )}
        </View>

        <View className="gap-2">
          <FormField
            key={formEpoch}
            label={t('organization.auditLog.filters.actorEmailLabel')}
            defaultValue={draft.actorEmail}
            autoCapitalize="none"
            autoCorrect={REWRITTEN_INPUT_AUTO_CORRECT}
            keyboardType="email-address"
            placeholder={t('login.emailAddress')}
            className="rounded-md border border-input bg-background text-sm text-foreground"
            error={
              draftError === 'actorEmail' ? t('organization.inviteMember.emailError') : undefined
            }
            onChangeText={value => {
              setDraft(current => ({ ...current, actorEmail: value }));
            }}
          />
        </View>

        <View className="gap-3">
          <FormFieldLabel label={t('organization.auditLog.filters.dateRangeLabel')} />
          <View className="flex-row flex-wrap gap-2">
            <FilterChip
              label={t('organization.auditLog.filters.timeAll')}
              selected={draft.timeRange === 'all'}
              testID="audit-log-filter-time-all"
              onPress={() => {
                setTimeRange('all');
              }}
            />
            {AUDIT_LOG_TIME_PRESETS.map(option => (
              <FilterChip
                key={option.preset}
                label={t(option.labelKey)}
                selected={draft.timeRange === option.preset}
                testID={`audit-log-filter-time-${option.preset}`}
                onPress={() => {
                  setPreset(option.preset);
                }}
              />
            ))}
            <FilterChip
              label={t('organization.auditLog.filters.timeCustom')}
              selected={draft.timeRange === 'custom'}
              testID="audit-log-filter-time-custom"
              onPress={() => {
                setTimeRange('custom');
              }}
            />
          </View>
          {draft.timeRange === 'custom' ? (
            <View className="gap-3">
              <View className="gap-2">
                <FormFieldLabel label={t('organization.auditLog.filters.startDate')} />
                <Button
                  variant="outline"
                  accessibilityLabel={startDateAccessibilityLabel}
                  testID="audit-log-filter-start-date"
                  onPress={() => {
                    setActivePicker(current => (current === 'start' ? null : 'start'));
                  }}
                >
                  <Text>{startDateValue}</Text>
                </Button>
                {activePicker === 'start' ? (
                  <>
                    <DateTimePicker
                      value={draft.customStartDate ?? new Date()}
                      mode="date"
                      display={Platform.OS === 'ios' ? 'spinner' : 'default'}
                      locale={i18n.language}
                      positiveButton={{ label: t('common.done') }}
                      negativeButton={{ label: t('common.cancel') }}
                      onDismiss={() => {
                        setActivePicker(null);
                      }}
                      onValueChange={(_event, date) => {
                        setCustomDate('start', date);
                      }}
                    />
                    {Platform.OS === 'ios' ? (
                      <Button
                        variant="ghost"
                        onPress={() => {
                          setActivePicker(null);
                        }}
                      >
                        <Text>{t('common.done')}</Text>
                      </Button>
                    ) : null}
                  </>
                ) : null}
              </View>
              <View className="gap-2">
                <FormFieldLabel label={t('organization.auditLog.filters.endDate')} />
                <Button
                  variant="outline"
                  accessibilityLabel={endDateAccessibilityLabel}
                  testID="audit-log-filter-end-date"
                  onPress={() => {
                    setActivePicker(current => (current === 'end' ? null : 'end'));
                  }}
                >
                  <Text>{endDateValue}</Text>
                </Button>
                {activePicker === 'end' ? (
                  <>
                    <DateTimePicker
                      value={draft.customEndDate ?? new Date()}
                      mode="date"
                      display={Platform.OS === 'ios' ? 'spinner' : 'default'}
                      locale={i18n.language}
                      positiveButton={{ label: t('common.done') }}
                      negativeButton={{ label: t('common.cancel') }}
                      onDismiss={() => {
                        setActivePicker(null);
                      }}
                      onValueChange={(_event, date) => {
                        setCustomDate('end', date);
                      }}
                    />
                    {Platform.OS === 'ios' ? (
                      <Button
                        variant="ghost"
                        onPress={() => {
                          setActivePicker(null);
                        }}
                      >
                        <Text>{t('common.done')}</Text>
                      </Button>
                    ) : null}
                  </>
                ) : null}
              </View>
              <AccessibleStatus
                message={
                  draftError === 'timeRange'
                    ? t('organization.auditLog.filters.rangeInvalid')
                    : null
                }
                className="text-sm"
              />
            </View>
          ) : null}
        </View>

        <Button
          variant="ghost"
          size="sm"
          testID="audit-log-filter-clear-all"
          onPress={handleClearAll}
        >
          <Text>{t('common.clearFilters')}</Text>
        </Button>
      </SheetScrollView>
    </Sheet>
  );
}
