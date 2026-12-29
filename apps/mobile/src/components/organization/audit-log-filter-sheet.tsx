/* eslint-disable max-lines -- the filter sheet owns its draft state, date pickers and action group */
import { DateTimePicker } from '@expo/ui/community/datetime-picker';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, ScrollView, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { RowGroup } from '@/components/ui/row-group';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { formatDate } from '@/lib/format';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn, parseTimestamp } from '@/lib/utils';

import {
  auditActionLabel,
  KNOWN_AUDIT_ACTIONS,
  type OrgAuditLogAction,
} from './audit-log-action-label';
import {
  endOfLocalDayIso,
  isInvalidAuditDateRange,
  isValidAuditActorEmail,
  normalizeAuditLogActions,
  normalizeAuditLogSearch,
  type OrgAuditLogFilters,
  startOfLocalDayIso,
} from './audit-log-filters';

const AUDIT_DATE = { year: 'numeric', month: 'short', day: 'numeric' } as const;
const MAX_BODY_HEIGHT_FRACTION = 0.7;

type AuditLogFilterSheetProps = {
  visible: boolean;
  filters: OrgAuditLogFilters;
  onApply: (filters: OrgAuditLogFilters) => void;
  onClose: () => void;
};

function parseFilterDate(value: string | undefined): Date | null {
  if (value === undefined) {
    return null;
  }
  const date = parseTimestamp(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatFilterDate(date: Date, locale: string): string {
  return formatDate(date, locale, AUDIT_DATE);
}

/**
 * The audit log's action, actor and date filters. Draft edits stay local to the
 * sheet and are committed together on Apply; Cancel or a dismissal discards
 * them. Each open remounts the body so the next draft starts from the committed
 * filters without moving the native sheet off screen.
 */
export function AuditLogFilterSheet({
  visible,
  filters,
  onApply,
  onClose,
}: Readonly<AuditLogFilterSheetProps>) {
  const [presented, setPresented] = useState(visible);
  const [generation, setGeneration] = useState(0);
  const wasVisibleRef = useRef(visible);

  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      setGeneration(value => value + 1);
      setPresented(true);
    } else if (!visible) {
      wasVisibleRef.current = false;
    }
    if (visible) {
      wasVisibleRef.current = true;
    }
  }, [visible]);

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
        <AuditLogFilterSheetBody
          key={generation}
          filters={filters}
          onApply={onApply}
          onClose={onClose}
        />
      ) : null}
    </Sheet>
  );
}

function AuditLogFilterSheetBody({
  filters,
  onApply,
  onClose,
}: Readonly<Omit<AuditLogFilterSheetProps, 'visible'>>) {
  const { t, i18n } = useTranslation();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const [selectedActions, setSelectedActions] = useState<OrgAuditLogAction[]>(
    () => normalizeAuditLogActions(filters.action) ?? []
  );
  const actorEmailRef = useRef(filters.actorEmail ?? '');
  const [actorEmailInvalid, setActorEmailInvalid] = useState(false);
  const [startDate, setStartDate] = useState<Date | null>(() => parseFilterDate(filters.startTime));
  const [endDate, setEndDate] = useState<Date | null>(() => parseFilterDate(filters.endTime));
  const [activeDateField, setActiveDateField] = useState<'start' | 'end' | null>(null);

  const startTime = startDate === null ? undefined : startOfLocalDayIso(startDate);
  const endTime = endDate === null ? undefined : endOfLocalDayIso(endDate);
  const invalidDateRange = isInvalidAuditDateRange(startTime, endTime);

  const toggleAction = (action: OrgAuditLogAction) => {
    setSelectedActions(current =>
      current.includes(action)
        ? current.filter(candidate => candidate !== action)
        : [...current, action]
    );
  };

  const handleActorEmailChange = (text: string) => {
    actorEmailRef.current = text;
    const trimmed = text.trim();
    setActorEmailInvalid(trimmed !== '' && !isValidAuditActorEmail(trimmed));
  };

  const handleApply = () => {
    const email = actorEmailRef.current.trim();
    if (email !== '' && !isValidAuditActorEmail(email)) {
      setActorEmailInvalid(true);
      return;
    }
    if (invalidDateRange) {
      return;
    }
    const next: OrgAuditLogFilters = {};
    const fuzzySearch = normalizeAuditLogSearch(filters.fuzzySearch);
    if (fuzzySearch !== undefined) {
      next.fuzzySearch = fuzzySearch;
    }
    const actions = normalizeAuditLogActions(selectedActions);
    if (actions !== undefined) {
      next.action = actions;
    }
    if (email !== '') {
      next.actorEmail = email;
    }
    if (startTime !== undefined) {
      next.startTime = startTime;
    }
    if (endTime !== undefined) {
      next.endTime = endTime;
    }
    onApply(next);
  };

  const renderDateField = ({
    key,
    label,
    value,
    onChange,
  }: {
    key: 'start' | 'end';
    label: string;
    value: Date | null;
    onChange: (date: Date | null) => void;
  }) => (
    <View className="gap-1.5">
      <FormFieldLabel label={label} />
      <View className="flex-row flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          testID={`audit-log-filter-${key}-date`}
          accessibilityLabel={
            value === null
              ? label
              : t('organization.auditLog.filters.dateSelected', {
                  label,
                  date: formatFilterDate(value, i18n.language),
                })
          }
          onPress={() => {
            setActiveDateField(key);
          }}
        >
          <Text>
            {value === null
              ? t('organization.auditLog.filters.anyDate')
              : formatFilterDate(value, i18n.language)}
          </Text>
        </Button>
        {value === null ? null : (
          <Button
            variant="ghost"
            size="sm"
            testID={`audit-log-filter-${key}-date-clear`}
            accessibilityLabel={t('organization.auditLog.filters.clearDate', { field: label })}
            onPress={() => {
              onChange(null);
              if (activeDateField === key) {
                setActiveDateField(null);
              }
            }}
          >
            <Text>{t('organization.auditLog.filters.clearDateLabel')}</Text>
          </Button>
        )}
      </View>
      {activeDateField === key ? (
        <>
          <DateTimePicker
            value={value ?? new Date()}
            mode="date"
            display={Platform.OS === 'ios' ? 'spinner' : 'default'}
            locale={i18n.language}
            positiveButton={{ label: t('common.done') }}
            negativeButton={{ label: t('common.cancel') }}
            onDismiss={() => {
              setActiveDateField(null);
            }}
            onValueChange={(_event, date) => {
              onChange(date);
              if (Platform.OS === 'android') {
                setActiveDateField(null);
              }
            }}
          />
          {Platform.OS === 'ios' ? (
            <Button
              variant="ghost"
              onPress={() => {
                setActiveDateField(null);
              }}
            >
              <Text>{t('common.done')}</Text>
            </Button>
          ) : null}
        </>
      ) : null}
    </View>
  );

  return (
    <>
      <SheetHeader
        title={t('organization.auditLog.filters.title')}
        onDone={handleApply}
        onCancel={onClose}
        doneLabel={t('common.apply')}
        cancelLabel={t('common.cancel')}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <View className="bg-card" style={{ paddingBottom: insets.bottom }}>
        <ScrollView
          className="bg-card"
          contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}
          style={{ maxHeight: Math.round(windowHeight * MAX_BODY_HEIGHT_FRACTION) }}
          automaticallyAdjustKeyboardInsets
          keyboardShouldPersistTaps="handled"
        >
          <FormField
            label={t('organization.auditLog.filters.actorEmailLabel')}
            defaultValue={filters.actorEmail ?? undefined}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            error={
              actorEmailInvalid ? t('organization.auditLog.filters.invalidActorEmail') : undefined
            }
            onChangeText={handleActorEmailChange}
            testID="audit-log-filter-actor-email"
          />
          <View className="gap-2">
            <FormFieldLabel label={t('organization.auditLog.filters.actionsLabel')} />
            <RowGroup>
              {KNOWN_AUDIT_ACTIONS.map(action => (
                <ChoiceRow
                  key={action}
                  label={auditActionLabel(t, action)}
                  selected={selectedActions.includes(action)}
                  multi
                  testID={`audit-log-filter-action-${action}`}
                  onPress={() => {
                    toggleAction(action);
                  }}
                />
              ))}
            </RowGroup>
          </View>
          <View className="gap-2">
            <FormFieldLabel label={t('organization.auditLog.filters.dateRangeLabel')} />
            {renderDateField({
              key: 'start',
              label: t('organization.auditLog.filters.startDateLabel'),
              value: startDate,
              onChange: setStartDate,
            })}
            {renderDateField({
              key: 'end',
              label: t('organization.auditLog.filters.endDateLabel'),
              value: endDate,
              onChange: setEndDate,
            })}
            <AccessibleStatus
              message={
                invalidDateRange ? t('organization.auditLog.filters.invalidDateRange') : null
              }
              className="text-sm"
            />
          </View>
        </ScrollView>
      </View>
    </>
  );
}
