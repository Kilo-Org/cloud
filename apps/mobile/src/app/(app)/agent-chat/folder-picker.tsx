import { FlashList } from '@shopify/flash-list';
import { selectionHaptic } from '@/lib/haptics';
import { useRouter } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, View, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EmptyState, StateAction } from '@/components/empty-state';
import { PickerSheet } from '@/components/picker-sheet';
import { FolderOpen, RotateCcw } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useSideInsetMarginStyle } from '@/lib/screen-insets';
import { type DirectoryEntry, useListDirectories } from '@/lib/hooks/use-list-directories';
import { folderPickerSlot, UNFENCED_ROUTE_KEY, useRouteRegistry } from '@/lib/route-registry';
import { cn } from '@/lib/utils';

const SKELETON_ROW_COUNT = 5;

// FlashList takes `style`/`contentContainerStyle` (never `className`), so the
// list's `flex-1 bg-background` classes become the list style plus the themed
// background. The picker sheet renders its own scroll container
// (`scrollable={false}`), so the list fills the sheet's body.
const listStyle = { flex: 1 } satisfies ViewStyle;

/** The last path separator, accepting both POSIX and Windows relative paths. */
function lastSeparator(path: string): number {
  return Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
}

/** The last path segment, or the project name for the launch directory. */
function titleForPath(path: string, projectName: string): string {
  if (!path) {
    return projectName;
  }
  const slash = lastSeparator(path);
  return slash === -1 ? path : path.slice(slash + 1);
}

export default function FolderPickerScreen() {
  const router = useRouter();
  const colors = useThemeColors();
  const { bottom } = useSafeAreaInsets();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const { t } = useTranslation();
  const [bridge] = useState(() => folderPickerSlot.get(UNFENCED_ROUTE_KEY));
  const bridgeRef = useRef(bridge);
  useRouteRegistry(UNFENCED_ROUTE_KEY);
  // The listing hook owns the current path. A reopen at a child lists that
  // relative path, so its last segment is the title and Back returns to its
  // parent; a reopen at launch stays at the project name (Back hidden).
  const { state, list, getPath } = useListDirectories(bridge?.connectionId ?? null);

  // List the launch (or last confirmed) path once on mount. `bridge` and
  // `list` are both stable for this screen's lifetime, so this runs once.
  useEffect(() => {
    if (bridge) {
      list(bridge.currentPath);
    }
  }, [bridge, list]);

  const closePicker = useCallback(() => {
    router.back();
  }, [router]);

  const handleDone = useCallback(() => {
    selectionHaptic();
    // Unsupported means the CLI cannot list this folder: Done keeps the launch
    // directory (`""`), never the listed path. Every other state confirms the
    // listed folder.
    const path = state?.phase === 'unsupported' ? '' : (state?.path ?? '');
    bridgeRef.current?.onSelect(path);
    folderPickerSlot.clear(UNFENCED_ROUTE_KEY);
    bridgeRef.current = undefined;
    closePicker();
  }, [closePicker, state]);

  const openChild = useCallback(
    (child: DirectoryEntry) => {
      list(child.path);
    },
    [list]
  );

  // One drill step shared by the in-sheet Back control and the hardware Back
  // listener: lists the parent of the hook's synchronously updated path, so
  // several Back events in one render commit each move up one level.
  // Returns whether the sheet stayed open.
  const goBack = useCallback((): boolean => {
    const path = getPath();
    if (!path) {
      return false;
    }
    const slash = lastSeparator(path);
    // Restores the cached parent in-sheet and advances the requested path so
    // any in-flight child listing is ignored. Never `router.back`.
    list(slash === -1 ? '' : path.slice(0, slash));
    return true;
  }, [getPath, list]);

  if (!bridge) {
    return (
      <PickerSheet
        title={t('agentChat.folderPicker.fieldLabel')}
        onDone={closePicker}
        onCancel={closePicker}
        scrollable={false}
        expired
      />
    );
  }

  const currentPath = state?.path ?? bridge.currentPath;
  const isNested = currentPath !== '';
  const title = titleForPath(currentPath, bridge.projectName);
  const currentState = state;

  const data = currentState?.phase === 'ready' ? currentState.directories : [];
  const listContentStyle = { flexGrow: 1, paddingBottom: bottom } satisfies ViewStyle;
  let empty: ReactNode = null;
  if (currentState === null || currentState.phase === 'skeleton') {
    empty = (
      <>
        {Array.from({ length: SKELETON_ROW_COUNT }, (_, i) => (
          <RowSkeleton key={i} />
        ))}
      </>
    );
  } else if (currentState.phase === 'retryable') {
    empty = (
      <EmptyState
        icon={FolderOpen}
        title={t('agentChat.folderPicker.retryableTitle')}
        description={t('agentChat.folderPicker.retryableDescription')}
        action={
          <StateAction
            label={t('common.retry')}
            icon={RotateCcw}
            onPress={() => {
              list(currentState.path);
            }}
          />
        }
      />
    );
  } else if (currentState.phase === 'unsupported') {
    empty = (
      <EmptyState
        icon={FolderOpen}
        title={t('agentChat.folderPicker.unsupportedTitle')}
        description={t('agentChat.folderPicker.unsupportedDescription')}
      />
    );
  } else if (data.length === 0) {
    empty = (
      <EmptyState
        icon={FolderOpen}
        title={t('agentChat.folderPicker.emptyTitle')}
        description={t('agentChat.folderPicker.emptyDescription')}
      />
    );
  }

  return (
    <PickerSheet
      title={title}
      onDone={handleDone}
      onCancel={isNested ? () => void goBack() : undefined}
      cancelLabel={isNested ? t('common.back') : undefined}
      onHardwareBack={goBack}
      scrollable={false}
    >
      {currentState !== null && currentState.phase !== 'skeleton' && data.length === 0 ? (
        empty
      ) : (
        <FlashList
          nestedScrollEnabled
          style={[listStyle, { backgroundColor: colors.background }, sideInsetMarginStyle]}
          data={data}
          // FlashList stores its props during render and can index `data` past
          // its end for a render React discarded; the fallbacks are the ones
          // FlashList uses when these callbacks are absent (see the model
          // picker's comment).
          keyExtractor={(entry: DirectoryEntry | undefined, index) => entry?.path ?? String(index)}
          maintainVisibleContentPosition={{ disabled: true }}
          contentContainerStyle={listContentStyle}
          ListHeaderComponent={
            data.length > 0 ? (
              <View className="px-4 pb-2 pt-3">
                <Text variant="muted" className="text-sm">
                  {t('agentChat.folderPicker.tapToListHint')}
                </Text>
              </View>
            ) : null
          }
          ListEmptyComponent={empty}
          scrollEnabled={data.length > 0}
          renderItem={({ item }) =>
            // FlashList can ask for an index past the end of a shorter rows
            // array React discarded; the row is then undefined (the model
            // picker carries the same guard for the same reason).
            item ? (
              <Pressable
                className={cn(
                  ROW_TARGET_CLASS,
                  'flex-row items-center gap-3 border-b-[0.5px] border-hair-soft px-4 py-3 active:bg-secondary'
                )}
                onPress={() => {
                  openChild(item);
                }}
                accessibilityRole="button"
                accessibilityLabel={item.name}
                accessibilityHint={t('agentChat.folderPicker.tapToListHint')}
              >
                <View className="min-w-0 flex-1">
                  <Text className="text-sm font-medium" numberOfLines={1}>
                    {item.name}
                  </Text>
                </View>
                <View
                  pointerEvents="none"
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                >
                  <RowChevron />
                </View>
              </Pressable>
            ) : null
          }
        />
      )}
    </PickerSheet>
  );
}
