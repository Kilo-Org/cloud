import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ChoiceRow } from '@/components/ui/choice-row';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Building2 } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

/** The share of the window a scope list may fill before it scrolls inside the sheet. */
const SCOPE_LIST_MAX_WINDOW_FRACTION = 0.5;

export type UsageScopePickerOption = Readonly<{
  /** Selection token passed to the screen and written to the breakdown URL. */
  value: string;
  /** Displayed scope name, already localized by the screen. */
  label: string;
}>;

type UsageScopePickerProps = Readonly<{
  value: string;
  options: readonly UsageScopePickerOption[];
  onChange: (value: string) => void;
  /** Development fixtures open the choice sheet on mount. */
  defaultOpen?: boolean;
  testID?: string;
}>;

/**
 * A single grouped row that opens the native scope sheet with one `ChoiceRow`
 * per selectable scope. The parent owns the selection; the picker only closes
 * the sheet after handing back the chosen token.
 */
export function UsageScopePicker({
  value,
  options,
  onChange,
  defaultOpen = false,
  testID = 'usage-scope-picker',
}: UsageScopePickerProps) {
  const { t } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const [open, setOpen] = useState(defaultOpen);
  // Keep the sheet body mounted through its native dismiss animation, the same
  // way the usage filter sheet does.
  const [sheetPresented, setSheetPresented] = useState(defaultOpen);
  useEffect(() => {
    if (open) {
      setSheetPresented(true);
    }
  }, [open]);
  const isPresented = open || sheetPresented;
  const selectedLabel = options.find(option => option.value === value)?.label ?? '';

  return (
    <>
      <RowGroup>
        <ConfigureRow
          icon={Building2}
          title={t('usage.scope.title')}
          subtitle={selectedLabel}
          onPress={() => {
            setOpen(true);
          }}
          testID={testID}
        />
      </RowGroup>
      <Sheet
        visible={open}
        onClose={() => {
          setOpen(false);
        }}
        onDismiss={() => {
          setSheetPresented(false);
        }}
        dismissGestures={false}
      >
        {isPresented ? (
          <>
            <SheetHeader
              title={t('usage.scope.title')}
              onDone={() => {
                setOpen(false);
              }}
              variant="close"
              topInset="never"
              underHandle
              surfaceClassName="bg-card"
            />
            <View className={cn(SCREEN_BODY_CLASS, 'pb-6')}>
              <ScrollView
                style={{ maxHeight: Math.round(windowHeight * SCOPE_LIST_MAX_WINDOW_FRACTION) }}
                showsVerticalScrollIndicator={false}
              >
                <RowGroup>
                  {options.map(option => (
                    <ChoiceRow
                      key={option.value}
                      label={option.label}
                      selected={option.value === value}
                      testID={`${testID}-option-${option.value}`}
                      onPress={() => {
                        onChange(option.value);
                        setOpen(false);
                      }}
                    />
                  ))}
                </RowGroup>
              </ScrollView>
            </View>
          </>
        ) : null}
      </Sheet>
    </>
  );
}

type UsageScopeIndicatorProps = Readonly<{
  organizationName?: string | null;
  canSwitchToOrganization?: boolean;
  onSwitchToOrganization?: () => void;
}>;

/**
 * The notice shown when an organization usage screen is reading the caller's
 * own usage. Organization admins also get the action back to organization-wide
 * usage; members only see the read-only notice.
 */
export function UsageScopeIndicator({
  organizationName,
  canSwitchToOrganization = false,
  onSwitchToOrganization,
}: UsageScopeIndicatorProps) {
  const { t } = useTranslation();
  return (
    <Card>
      <Text variant="muted">
        {t('usage.scope.myUsageNotice', {
          organization: organizationName ?? t('usage.scope.thisOrganization'),
        })}
      </Text>
      {canSwitchToOrganization && onSwitchToOrganization !== undefined ? (
        <Button
          variant="outline"
          size="sm"
          testID="usage-scope-switch-org"
          onPress={onSwitchToOrganization}
        >
          <Text>{t('usage.scope.viewOrgWide')}</Text>
        </Button>
      ) : null}
    </Card>
  );
}
