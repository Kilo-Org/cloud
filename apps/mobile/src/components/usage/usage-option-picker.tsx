import { Portal } from '@rn-primitives/portal';
import { type ComponentType, useEffect, useId, useState } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { ConfigureRow } from '@/components/ui/configure-row';
import { ChevronDown, type LucideProps } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { joinAccessibleName } from '@/lib/a11y/accessible-name';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

/** The share of the window a choice list may fill before it scrolls inside the sheet. */
const OPTION_LIST_MAX_WINDOW_FRACTION = 0.5;

type UsageOptionPickerOption<T extends string = string> = Readonly<{
  value: T;
  label: string;
}>;

type UsageOptionPickerProps<T extends string> = Readonly<{
  icon: ComponentType<LucideProps>;
  title: string;
  value: T;
  options: readonly UsageOptionPickerOption<T>[];
  onChange: (value: T) => void;
  /** Development fixtures open the choice sheet on mount. */
  defaultOpen?: boolean;
  /** Renders the trigger as a compact chip so several pickers fit on one row. */
  compact?: boolean;
  testID?: string;
}>;

/**
 * A single grouped row that opens a native sheet with one `ChoiceRow` per
 * option. The parent owns the selection; the picker closes the sheet after
 * handing back the chosen value.
 */
export function UsageOptionPicker<T extends string>({
  icon,
  title,
  value,
  options,
  onChange,
  defaultOpen = false,
  compact = false,
  testID = 'usage-option-picker',
}: UsageOptionPickerProps<T>) {
  const { height: windowHeight } = useWindowDimensions();
  const colors = useThemeColors();
  const portalName = useId();
  const [open, setOpen] = useState(defaultOpen);
  const Icon = icon;
  // Keep the sheet body mounted through its native dismiss animation, the same
  // way the usage filter and scope sheets do.
  const [sheetPresented, setSheetPresented] = useState(defaultOpen);
  useEffect(() => {
    if (open) {
      setSheetPresented(true);
    }
  }, [open]);
  const isPresented = open || sheetPresented;
  const selectedLabel = options.find(option => option.value === value)?.label ?? '';
  const openSheet = () => {
    setOpen(true);
  };

  return (
    <>
      {compact ? (
        <Button
          variant="outline"
          size="sm"
          className="max-w-full min-w-0 shrink"
          accessibilityLabel={joinAccessibleName([title, selectedLabel])}
          onPress={openSheet}
          testID={testID}
        >
          <Icon size={14} color={colors.mutedForeground} />
          <Text className="text-xs" numberOfLines={1}>
            {selectedLabel}
          </Text>
          <ChevronDown size={12} color={colors.mutedForeground} />
        </Button>
      ) : (
        <RowGroup>
          <ConfigureRow
            icon={icon}
            title={title}
            subtitle={selectedLabel}
            onPress={openSheet}
            testID={testID}
          />
        </RowGroup>
      )}
      {isPresented ? (
        <Portal name={portalName}>
          {/* The sheet presents its own window: anchoring its host at the app
              root keeps its full-window frame out of the scrolling body it
              was opened from. */}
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
            <SheetHeader
              title={title}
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
                style={{ maxHeight: Math.round(windowHeight * OPTION_LIST_MAX_WINDOW_FRACTION) }}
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
          </Sheet>
        </Portal>
      ) : null}
    </>
  );
}
