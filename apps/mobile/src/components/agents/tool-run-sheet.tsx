import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { FlashList } from '@shopify/flash-list';
import { memo, useCallback } from 'react';
import { View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { SheetHeader } from '@/components/sheet-header';
import { SCREEN_GUTTER_DP } from '@/lib/layout';

import { MessageErrorBoundary } from './message-error-boundary';
import { SessionPageSheet } from './session-page-sheet';
import { ToolOneLineRow } from './tool-run-rows';
import { VanishedPartState } from './vanished-part-state';

// FlashList takes `style`/`contentContainerStyle` (never `className`), so the
// list fills the sheet body and the body gutter becomes a content style.
const listStyle = { flex: 1 } satisfies ViewStyle;
const listContentStyle = { paddingHorizontal: SCREEN_GUTTER_DP } satisfies ViewStyle;

function ToolRunTopPad() {
  return <View className="h-3" />;
}

function ToolRunRowSeparator() {
  return <View className="h-6" />;
}

function ToolRunBottomPad() {
  return <View className="h-6" />;
}

type ToolRunRowProps = {
  part: ToolPart;
  onOpenPart: (partId: string) => void;
};

const ToolRunRow = memo(function ToolRunRow({ part, onOpenPart }: Readonly<ToolRunRowProps>) {
  return (
    <MessageErrorBoundary resetKey={part.id}>
      <ToolOneLineRow
        part={part}
        onPress={() => {
          onOpenPart(part.id);
        }}
      />
    </MessageErrorBoundary>
  );
});

type ToolRunSheetProps = {
  visible: boolean;
  parts: readonly ToolPart[];
  onClose: () => void;
  onOpenPart: (partId: string) => void;
};

/**
 * Sheet listing every tool call of a condensed run, in run order, each rendered
 * one-line exactly as it would appear on the session page. A vanished run (no
 * live parts left) shows the shared `VanishedPartState` block. The sheet does
 * no I/O: a failed call's surface lives in its own part detail sheet.
 */
export function ToolRunSheet({ visible, parts, onClose, onOpenPart }: Readonly<ToolRunSheetProps>) {
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  // FlashList can index a shorter parts array from a render React discarded,
  // so both callbacks tolerate a missing item and fall back to the index/key.
  const keyExtractor = useCallback(
    (item: ToolPart | undefined, index: number) => item?.id ?? String(index),
    []
  );
  const renderItem = useCallback(
    ({ item }: { item: ToolPart | undefined }) =>
      item ? <ToolRunRow part={item} onOpenPart={onOpenPart} /> : null,
    [onOpenPart]
  );

  return (
    <SessionPageSheet visible={visible} onClose={onClose} dismissible>
      <SheetHeader
        title={t('agentChat.toolRun.sheetTitle')}
        onDone={onClose}
        doneLabel={t('common.done')}
        topInset="ios-page-sheet"
      />

      {parts.length === 0 ? (
        <VanishedPartState />
      ) : (
        <FlashList<ToolPart>
          nestedScrollEnabled
          style={listStyle}
          data={parts}
          maintainVisibleContentPosition={{ disabled: true }}
          contentContainerStyle={listContentStyle}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          ListHeaderComponent={<ToolRunTopPad />}
          ItemSeparatorComponent={ToolRunRowSeparator}
          ListFooterComponent={<ToolRunBottomPad />}
        />
      )}

      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
