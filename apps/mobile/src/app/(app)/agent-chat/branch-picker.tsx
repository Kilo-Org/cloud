import { FlashList } from '@shopify/flash-list';
import { useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { View, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';

import { PickerSheet } from '@/components/picker-sheet';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { type BranchPickerBridge } from '@/lib/picker-bridge';
import { branchPickerSlot, UNFENCED_ROUTE_KEY, useRouteRegistry } from '@/lib/route-registry';
import { useDetailScreenBottomPadding, useSideInsetMarginStyle } from '@/lib/screen-insets';

// The picker sheet renders its own scroll container (`scrollable={false}`), so
// the list fills the sheet's body. FlashList takes `style`/`contentContainerStyle`
// (never `className`), and the list carries the sheet background itself because
// no wrapping View may sit between the formSheet header and the list.
const listStyle = { flex: 1 } satisfies ViewStyle;

/**
 * The new-session branch picker, presented as the standard formSheet (same
 * shell as the repo/mode/model pickers). The shell's header carries the
 * dismiss controls and the rows render below it, so a Cancel control can
 * never float over — or drift away from — the branch rows.
 */
export default function BranchPickerScreen() {
  const router = useRouter();
  const colors = useThemeColors();
  const bottomClearance = useDetailScreenBottomPadding();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const { t } = useTranslation();
  useRouteRegistry(UNFENCED_ROUTE_KEY);
  // Lazy init reads the slot synchronously on first render — no effect, no
  // "Options expired" flash before a later effect populates state.
  const [bridge] = useState(() => branchPickerSlot.get(UNFENCED_ROUTE_KEY));

  function close() {
    router.back();
  }

  const handleSelect = useCallback(
    (picker: BranchPickerBridge, branch: string) => {
      picker.onSelect(branch);
      branchPickerSlot.clear(UNFENCED_ROUTE_KEY);
      router.back();
    },
    [router]
  );

  // Hoisted so the virtualized list keeps one renderer identity across
  // unrelated screen renders. The undefined guard covers a stale index past
  // the end of a shorter rows array from a discarded render.
  const renderItem = useCallback(
    ({ item }: { item: string | undefined }) => {
      if (!item || !bridge) {
        return null;
      }
      const isSelected = item === bridge.selectedBranch;
      const isDefault = item === bridge.defaultBranch;
      return (
        <ChoiceRow
          className="border-b-[0.5px] border-hair-soft"
          selected={isSelected}
          accessibleName={t('agentChat.newSession.branchAccessibility', { label: item })}
          onPress={() => {
            handleSelect(bridge, item);
          }}
        >
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <Text
              className="min-w-0 flex-1 text-sm font-medium"
              numberOfLines={1}
              ellipsizeMode="middle"
            >
              {item}
            </Text>
            {isDefault ? (
              <Text variant="muted" className="text-xs">
                {t('agentChat.newSession.branchDefault')}
              </Text>
            ) : null}
          </View>
        </ChoiceRow>
      );
    },
    [bridge, handleSelect, t]
  );

  if (!bridge) {
    return (
      <PickerSheet
        title={t('agentChat.newSession.branchPickerTitle')}
        onDone={close}
        onCancel={close}
        scrollable={false}
        expired
      />
    );
  }

  return (
    <PickerSheet
      title={t('agentChat.newSession.branchPickerTitle')}
      onDone={close}
      onCancel={close}
      scrollable={false}
    >
      {/* The provider holds branches this list cannot include. The rows below
          are real but not the whole repository, so the sheet says so before the
          list starts rather than after a thousand rows. */}
      <FlashList<string>
        nestedScrollEnabled
        style={[listStyle, { backgroundColor: colors.background }, sideInsetMarginStyle]}
        data={bridge.branches}
        maintainVisibleContentPosition={{ disabled: true }}
        contentContainerStyle={{ paddingBottom: bottomClearance }}
        keyboardShouldPersistTaps="handled"
        // FlashList can ask for an index past the end of a shorter rows array
        // from a render React discarded, so the key falls back to the index.
        keyExtractor={(item: string | undefined, index) => item ?? String(index)}
        ListHeaderComponent={
          bridge.truncated ? (
            <View className="border-b-[0.5px] border-hair-soft px-4 py-3">
              <Text variant="muted">{t('agentChat.newSession.branchListIncomplete')}</Text>
            </View>
          ) : undefined
        }
        renderItem={renderItem}
      />
    </PickerSheet>
  );
}
