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

/** One navigation step in the in-sheet drill/Back stack. */
type NavFrame = { path: string; title: string };

export default function FolderPickerScreen() {
  const router = useRouter();
  const colors = useThemeColors();
  const { bottom } = useSafeAreaInsets();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const { t } = useTranslation();
  const [bridge] = useState(() => folderPickerSlot.get(UNFENCED_ROUTE_KEY));
  const bridgeRef = useRef(bridge);
  useRouteRegistry(UNFENCED_ROUTE_KEY);
  // Build the drill stack from the bridge so a reopen at a child shows the
  // child's name as the title and Back returns to its parent, while a reopen
  // at launch stays a single frame (Back hidden). The CLI returns each entry's
  // `path` relative to the launch directory, whose last segment is its `name`;
  // a Windows CLI may use `\` separators, so the SDK accepts `/` or `\`. The
  // last segment is the correct frame title.
  const [stack, setStack] = useState<NavFrame[]>(() => {
    if (!bridge) {
      return [];
    }
    const frames: NavFrame[] = [{ path: '', title: bridge.projectName }];
    if (bridge.currentPath) {
      let prefix = '';
      for (const segment of bridge.currentPath.split('/')) {
        prefix = prefix ? `${prefix}/${segment}` : segment;
        frames.push({ path: prefix, title: segment });
      }
    }
    return frames;
  });
  const { state, list } = useListDirectories(bridge?.connectionId ?? null);
  // Mirrors the stack synchronously so rapid Back presses each pop one frame.
  const stackRef = useRef(stack);
  stackRef.current = stack;
  const currentPath = stack.at(-1)?.path;

  // The drill stack's top frame is the single source of truth for the listed
  // path. Mount lists the initial frame once; navigation lists the new top
  // frame in the same batch as the stack so a cached parent renders ready on
  // the first commit instead of flashing a skeleton frame.
  useEffect(() => {
    const path = stackRef.current.at(-1)?.path;
    if (path !== undefined) {
      list(path);
    }
  }, [list]);

  const showPath = useCallback(
    (next: NavFrame[]) => {
      stackRef.current = next;
      setStack(next);
      const path = next.at(-1)?.path;
      if (path !== undefined) {
        list(path);
      }
    },
    [list]
  );

  const closePicker = useCallback(() => {
    router.back();
  }, [router]);

  const handleDone = useCallback(() => {
    selectionHaptic();
    // Unsupported means the CLI cannot list this folder: Done keeps the launch
    // directory (`""`), never the listed path. Every other state confirms the
    // listed folder.
    const path = state?.phase === 'unsupported' ? '' : (stack.at(-1)?.path ?? '');
    bridgeRef.current?.onSelect(path);
    folderPickerSlot.clear(UNFENCED_ROUTE_KEY);
    bridgeRef.current = undefined;
    closePicker();
  }, [closePicker, stack, state]);

  const openChild = useCallback(
    (child: DirectoryEntry) => {
      showPath([...stackRef.current, { path: child.path, title: child.name }]);
    },
    [showPath]
  );

  // One drill step shared by the in-sheet Back control and the hardware Back
  // listener: pops the deepest frame and restores the cached parent listing.
  // Returns whether a frame was popped (the sheet stays open).
  const goBack = useCallback((): boolean => {
    if (stackRef.current.length <= 1) {
      return false;
    }
    showPath(stackRef.current.slice(0, -1));
    return true;
  }, [showPath]);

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

  const current = stack.at(-1);
  const isNested = stack.length > 1;
  const title = current?.title ?? bridge.projectName;
  const currentState = state?.path === currentPath ? state : null;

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
