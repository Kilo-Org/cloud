import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { type TFunction } from 'i18next';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  useWindowDimensions,
  View,
} from 'react-native';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';

import {
  useKeyboardMotionHeight,
  useKeyboardMotionTransition,
} from '@/components/keyboard-motion-provider';
import { ImportPreviewRow } from '@/components/ssh/import-preview-row';
import { Button } from '@/components/ui/button';
import { Eyebrow } from '@/components/ui/eyebrow';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { clampReservedBand, type FrameMeasurement } from '@/lib/body-viewport';
import { scrollFocusedInputAboveKeyboard } from '@/lib/keyboard-reveal';
import { SCREEN_GUTTER_DP } from '@/lib/layout';
import { useDetailScreenBottomPadding, useSideInsetMarginStyle } from '@/lib/screen-insets';
import {
  type SshConfigHostDraft,
  type SshConfigPlan,
  type SshConfigSkippedHost,
} from '@/lib/ssh/config-import';

function skipMessage(t: TFunction, skipped: SshConfigSkippedHost): string {
  return skipped.reason === 'noUsername'
    ? t('ssh.import.skippedNoUsername', { alias: skipped.alias })
    : t('ssh.import.skippedInvalidPort', { alias: skipped.alias });
}

type EmptyPreviewRow = Readonly<{ kind: 'empty' }>;
type PreviewRow = SshConfigHostDraft | EmptyPreviewRow;

// The list always holds at least one row: FlashList mis-lays-out an empty →
// populated transition on a list that was already mounted with no data, so the
// sentinel keeps the swap to real hosts a populated → populated data update.
const EMPTY_ROW: EmptyPreviewRow = { kind: 'empty' };
const EMPTY_ROWS: readonly PreviewRow[] = [EMPTY_ROW];
const EMPTY_HOSTS: readonly SshConfigHostDraft[] = [];
const FRAME_STYLE = { flex: 1 };
const LIST_STYLE = { flex: 1 };
const REVEAL_DELAY_MS = 400;

function isHostDraft(row: PreviewRow): row is SshConfigHostDraft {
  return 'alias' in row;
}

type SshConfigImportPreviewProps = Readonly<{
  /** The plan to preview, or null while no current plan is shown. */
  plan: SshConfigPlan | null;
  /** The form above the rows, kept mounted while the person types. */
  header?: ReactElement | null;
  /** The aliases the person unchecked. */
  unchecked: ReadonlySet<string>;
  onToggle: (alias: string) => void;
  importing: boolean;
  canImport: boolean;
  onImport: () => void;
}>;

/** What the config describes, one row per host, with the import itself last. */
export function SshConfigImportPreview({
  plan,
  header,
  unchecked,
  onToggle,
  importing,
  canImport,
  onImport,
}: SshConfigImportPreviewProps) {
  const { t } = useTranslation();
  const paddingBottom = useDetailScreenBottomPadding();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const listRef = useRef<FlashListRef<PreviewRow>>(null);
  const keyboardHeight = useKeyboardMotionHeight();
  const { height: windowHeight } = useWindowDimensions();
  const offsetRef = useRef(0);
  const occlusionRef = useRef(0);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastFrameRef = useRef<{ width: number; height: number } | null>(null);
  const [measuredFrame, setMeasuredFrame] = useState<FrameMeasurement | null>(null);

  const keyboardInsetStyle = useAnimatedStyle(() => ({
    paddingBottom: clampReservedBand(
      Math.max(keyboardHeight.value, 0),
      measuredFrame,
      windowHeight
    ),
  }));

  const scheduleReveal = useCallback(() => {
    clearTimeout(revealTimerRef.current);
    revealTimerRef.current = setTimeout(() => {
      revealTimerRef.current = undefined;
      occlusionRef.current = Math.max(keyboardHeight.value, 0);
      scrollFocusedInputAboveKeyboard({
        current:
          listRef.current === null
            ? null
            : {
                scrollTo: ({ y, animated }) => {
                  listRef.current?.scrollToOffset({ offset: y, animated: animated ?? true });
                },
              },
        offsetRef,
        occlusionRef,
        windowHeight,
      });
    }, REVEAL_DELAY_MS);
  }, [keyboardHeight, windowHeight]);

  // The list's frame reserves the IME itself, so the focused-field reveal runs
  // only on focus. Re-run it once a settled keyboard transition or rotation has
  // landed, matching DetailScreenScrollView's frame-inset behavior.
  const handleKeyboardTransition = useCallback(
    (settledHeight: number) => {
      if (settledHeight > 0) {
        scheduleReveal();
      } else {
        clearTimeout(revealTimerRef.current);
        revealTimerRef.current = undefined;
      }
    },
    [scheduleReveal]
  );
  useKeyboardMotionTransition(handleKeyboardTransition);
  useEffect(
    () => () => {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = undefined;
    },
    []
  );

  const handleFrameLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      setMeasuredFrame(previous =>
        previous?.height === height && previous.windowHeight === windowHeight
          ? previous
          : { height, windowHeight }
      );
      const last = lastFrameRef.current;
      lastFrameRef.current = { width, height };
      if (
        keyboardHeight.value > 0 &&
        last != null &&
        (last.width !== width || last.height !== height)
      ) {
        // The layout event fires before the list re-lays out its rows at the
        // new frame; reveal after it lands.
        scheduleReveal();
      }
    },
    [keyboardHeight, scheduleReveal, windowHeight]
  );

  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    offsetRef.current = event.nativeEvent.contentOffset.y;
  }, []);

  const hosts = plan?.hosts ?? EMPTY_HOSTS;
  const rows: readonly PreviewRow[] = hosts.length > 0 ? hosts : EMPTY_ROWS;
  const contentContainerStyle = useMemo(
    () => ({
      paddingBottom,
      paddingHorizontal: SCREEN_GUTTER_DP,
      paddingTop: SCREEN_GUTTER_DP,
    }),
    [paddingBottom]
  );

  const showEmptyMessage = plan !== null && hosts.length === 0;
  // FlashList skips re-rendering cells when both `data` and `extraData` keep
  // their identity. The sentinel empty row keeps `data` constant across the
  // no-plan / empty-plan swap, so the empty-message flag must be in `extraData`.
  const extraData = useMemo(() => ({ unchecked, showEmptyMessage }), [showEmptyMessage, unchecked]);

  const renderItem = useCallback(
    ({ item }: { item: PreviewRow | undefined }) => {
      if (item === undefined) {
        return null;
      }
      if (!isHostDraft(item)) {
        return showEmptyMessage ? (
          <Text className="pb-2 text-sm text-muted-foreground">
            {t('ssh.import.nothingDescription')}
          </Text>
        ) : null;
      }
      return (
        <View className="pb-2">
          <ImportPreviewRow draft={item} checked={!unchecked.has(item.alias)} onToggle={onToggle} />
        </View>
      );
    },
    [onToggle, showEmptyMessage, t, unchecked]
  );

  const footer =
    plan === null ? null : (
      // The last row (or the empty message) carries `pb-2`, so the footer adds
      // the same 7pt to preserve the old 14pt gap before the import block.
      <View className="gap-4 pt-2">
        {plan.skipped.length > 0 ? (
          <View className="gap-1">
            <Eyebrow>{t('ssh.import.notImported')}</Eyebrow>
            {plan.skipped.map(skipped => (
              <Text key={skipped.alias} className="text-xs text-muted-foreground">
                {skipMessage(t, skipped)}
              </Text>
            ))}
          </View>
        ) : null}

        <Button
          className={STATE_ACTION_CLASS}
          loading={importing}
          disabled={importing || !canImport}
          onPress={onImport}
        >
          <Text>{t('ssh.import.apply')}</Text>
        </Button>
      </View>
    );

  return (
    <Animated.View
      style={[FRAME_STYLE, sideInsetMarginStyle, keyboardInsetStyle]}
      onLayout={handleFrameLayout}
    >
      <FlashList<PreviewRow>
        ref={listRef}
        style={LIST_STYLE}
        contentContainerStyle={contentContainerStyle}
        data={rows}
        extraData={extraData}
        keyExtractor={(item: PreviewRow | undefined, index) =>
          item !== undefined && isHostDraft(item) ? item.alias : String(index)
        }
        renderItem={renderItem}
        ListHeaderComponent={header}
        ListFooterComponent={footer}
        maintainVisibleContentPosition={{ disabled: true }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        onScroll={handleScroll}
        scrollEventThrottle={16}
      />
    </Animated.View>
  );
}
