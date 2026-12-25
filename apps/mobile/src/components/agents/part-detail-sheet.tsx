import { type Part } from '@kilocode/cloud-agent-sdk';
import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { CenteredState } from '@/components/centered-state';
import { SheetHeader } from '@/components/sheet-header';
import { SelectableText } from '@/components/ui/selectable-text';
import { Text } from '@/components/ui/text';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { getLanguageSnapshot } from '@/i18n';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';
import { useTranslatedToolSummary } from '@/lib/tool-summary-translation/use-translated-tool-summary';

import { MONO_SCROLL_TEXT_MODE_OPTIONS, type MonoScrollTextMode } from './mono-scroll-block-model';
import { MonoScrollSheetProvider } from './mono-scroll-block';
import { SessionPageSheet } from './session-page-sheet';
import {
  getPartDetailTitle,
  shouldAutoFollowPartDetail,
  shouldCenterPartDetail,
} from './part-detail-model';
import { isPartStreaming, isReasoningPart, isToolPart } from './part-types';
import { useToolCardImageUri } from './tool-card-image-cache';
import { ToolPartDetailBody } from './tool-part-detail-body';
import { buildResultRowsModel, type ResultRowsKind } from './tool-list-model';
import { useIsUntrustedTranscript } from './untrusted-transcript-context';
import { usePartDetailAutoScroll } from './use-part-detail-auto-scroll';
import { VanishedPartState } from './vanished-part-state';

type PartDetailSheetProps = {
  visible: boolean;
  part: Part | null;
  onClose: () => void;
  /** Fires after the native dismiss animation completes. */
  onDismiss?: () => void;
};

function renderPartContent(part: Part): ReactNode {
  if (isReasoningPart(part)) {
    // While streaming, plain Text instead of SelectableText: the read-only
    // TextInput re-lays-out the whole growing UITextView on every tick
    // (dropped frames), and UIKit resets any selection on each text change
    // anyway. The finished part swaps back to the selectable path.
    if (isPartStreaming(part)) {
      return <Text className="text-sm leading-[1.25rem] text-muted-foreground">{part.text}</Text>;
    }
    return (
      <SelectableText className="text-sm leading-[1.25rem] text-muted-foreground">
        {part.text}
      </SelectableText>
    );
  }
  return null;
}

/**
 * Detail sheet for a non-message transcript part. Follows the message-details
 * sheet: a pageSheet modal with a SheetHeader, scroll content, and a safe-area
 * footer. A vanished part (its id no longer resolves in the live messages)
 * shows `VanishedPartState` as the sheet body; tool parts render the shared body
 * dispatcher; reasoning parts render full selectable text. Reasoning and mono
 * blocks are selectable here because the sheet is outside
 * `InMessageBubbleContext`.
 *
 * Mono text display mode: defaults to `wrap`, delivered to mounted mono blocks
 * through `MonoScrollSheetContext` with a presence tracker that shows the
 * `Text display` segmented control only while mono content is mounted. The
 * mode survives stream-driven re-renders and the leave animation
 * (`visible -> false` only starts it) and resets to `wrap` when the native
 * dismissal reports through `onDismiss`, because the host keeps the sheet
 * mounted. The failed-image state resets on the same report.
 *
 * While a reasoning part streams, the sheet auto-follows the growing text:
 * follow stops on drag or momentum and resumes when the user returns to the
 * bottom, and it resets to at-bottom on close. Streaming reasoning renders
 * plain `Text` instead of `SelectableText` for frame rate, then swaps back to
 * the selectable path when the part finishes.
 */
export function PartDetailSheet({
  visible,
  part,
  onClose,
  onDismiss,
}: Readonly<PartDetailSheetProps>) {
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  const untrusted = useIsUntrustedTranscript();
  const detailTitle = useMemo(
    () => (part ? getPartDetailTitle(part) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the language snapshot is a real input: getPartDetailTitle resolves its copy through i18n, so the title must re-derive when the app language changes
    [part, getLanguageSnapshot()]
  );
  const resultKind: ResultRowsKind | null =
    part !== null &&
    isToolPart(part) &&
    (part.tool === 'glob' || part.tool === 'grep' || part.tool === 'list')
      ? part.tool
      : null;
  const resultOutput =
    part !== null && isToolPart(part) && part.state.status === 'completed'
      ? part.state.output
      : undefined;
  const resultModel = useMemo(
    () => (resultKind && resultOutput ? buildResultRowsModel(resultOutput, resultKind) : undefined),
    [resultKind, resultOutput]
  );
  const shownText = useTranslatedToolSummary(
    detailTitle?.text ?? t('common.details'),
    (detailTitle?.translatable ?? false) && !untrusted,
    part?.id
  );
  // The translated summary is the row's own text, so the header opens on the
  // cached translation; only the separator and the app-copy prefix are added
  // here. A prefixless title (reasoning, fallback) is the text alone.
  const shownTitle = detailTitle?.prefix ? `${detailTitle.prefix}: ${shownText}` : shownText;
  const [textMode, setTextMode] = useState<MonoScrollTextMode>('wrap');
  const [monoCount, setMonoCount] = useState(0);
  const [failedImage, setFailedImage] = useState<{ partId: string; uri: string } | null>(null);
  const trackMonoBlock = useCallback(() => {
    setMonoCount(count => count + 1);
    return () => {
      setMonoCount(count => count - 1);
    };
  }, []);
  const handleDismiss = useCallback(() => {
    setTextMode('wrap');
    setFailedImage(null);
    onDismiss?.();
  }, [onDismiss]);
  const sheetContext = useMemo(
    () => ({ mode: textMode, track: trackMonoBlock }),
    [textMode, trackMonoBlock]
  );
  const autoFollow = usePartDetailAutoScroll({
    enabled: visible && shouldAutoFollowPartDetail(part),
    resetKey: visible ? 'open' : 'closed',
  });
  const attachmentUri = useToolCardImageUri(part?.id ?? '', !untrusted);
  const imageFailed =
    failedImage !== null && failedImage.partId === part?.id && failedImage.uri === attachmentUri;
  const centered =
    part !== null &&
    shouldCenterPartDetail(part, attachmentUri !== undefined, { imageFailed, resultModel });
  const content =
    part === null ? null : (
      <MonoScrollSheetProvider value={sheetContext}>
        {isToolPart(part) ? (
          <ToolPartDetailBody
            part={part}
            resultModel={resultModel}
            imageFailed={imageFailed}
            onImageError={uri => {
              setFailedImage({ partId: part.id, uri });
            }}
          />
        ) : (
          renderPartContent(part)
        )}
      </MonoScrollSheetProvider>
    );

  const renderBody = (): ReactNode => {
    if (part === null) {
      // The part id no longer resolves in the live messages: the shared state
      // block is the whole body, so it must not sit in a second CenteredState.
      return <VanishedPartState />;
    }
    if (centered) {
      return (
        <CenteredState contentContainerClassName="px-4">
          <View className="items-center py-6">{content}</View>
        </CenteredState>
      );
    }
    return (
      <ScrollView
        ref={autoFollow.scrollRef}
        className="flex-1"
        contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}
        onScroll={autoFollow.handleScroll}
        onScrollBeginDrag={autoFollow.handleScrollBeginDrag}
        onScrollEndDrag={autoFollow.handleScrollEndDrag}
        onMomentumScrollBegin={autoFollow.handleMomentumScrollBegin}
        onMomentumScrollEnd={autoFollow.handleMomentumScrollEnd}
        onContentSizeChange={autoFollow.handleContentSizeChange}
        onLayout={autoFollow.handleLayout}
        scrollEventThrottle={16}
      >
        {content}
      </ScrollView>
    );
  };

  return (
    <SessionPageSheet visible={visible} onClose={onClose} onDismiss={handleDismiss} dismissible>
      <SheetHeader
        title={shownTitle}
        onDone={onClose}
        doneLabel={t('common.done')}
        topInset="ios-page-sheet"
      />

      {monoCount > 0 ? (
        <View className="px-4 pb-2 pt-3">
          <SegmentedControl<MonoScrollTextMode>
            accessibilityLabel={t('agentChat.partDetail.textDisplay')}
            options={MONO_SCROLL_TEXT_MODE_OPTIONS.map(o => ({
              value: o.value,
              label: t(o.labelKey),
            }))}
            value={textMode}
            onChange={setTextMode}
          />
        </View>
      ) : null}

      {renderBody()}

      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
