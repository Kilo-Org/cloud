import { type ComponentType, useEffect, useState } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { ConfigureRow } from '@/components/ui/configure-row';
import { type LucideProps } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Sheet } from '@/components/ui/sheet';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

/**
 * Header, handle and safe-area clearance reserved above and below the option
 * list. The rest of the window is available to the list; a short list sizes to
 * its rows and a long one scrolls to the bottom safe area instead of stopping
 * mid-window.
 */
const OPTION_SHEET_CHROME_HEIGHT = 140;

type UsageOptionPickerOption<T extends string> = Readonly<{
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
  testID?: string;
}>;

/**
 * One grouped trigger row that opens a native choice sheet for a usage trend
 * option (period, granularity, cost basis, metric or grouping). The parent owns
 * the selection and wraps trigger rows in a RowGroup.
 */
export function UsageOptionPicker<T extends string>({
  icon,
  title,
  value,
  options,
  onChange,
  defaultOpen = false,
  testID = 'usage-option-picker',
}: UsageOptionPickerProps<T>) {
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const optionListMaxHeight = Math.max(
    240,
    Math.round(windowHeight - insets.top - insets.bottom - OPTION_SHEET_CHROME_HEIGHT)
  );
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
      <ConfigureRow
        icon={icon}
        title={title}
        subtitle={selectedLabel}
        onPress={() => {
          setOpen(true);
        }}
        testID={testID}
      />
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
                style={{ maxHeight: optionListMaxHeight }}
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
