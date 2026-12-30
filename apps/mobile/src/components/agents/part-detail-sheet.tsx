import { type Part } from '@kilocode/cloud-agent-sdk';
import { readToolDetailMarker } from '@kilocode/cloud-agent-sdk/tool-part-detail';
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
import { resolveReadFileDisplay } from './read-tool-markdown';
import { useToolCardImageUri } from './tool-card-image-cache';
import { ToolDetailNotice, ToolPartDetailBoundary } from './tool-part-detail-boundary';
import { ToolPartDetailBody } from './tool-part-detail-body';
import { buildResultRowsModel, buildTodoListModel, type ResultRowsKind } from './tool-list-model';
import { toolPartInput } from './tool-part-input';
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

type FailedImage = { partId: string; uri: string };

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
  const untrusted = useIsUntrustedTranscript();
  if (part !== null && isToolPart(part) && readToolDetailMarker(part) !== undefined) {
    return (
      <ToolPartDetailBoundary part={part} visible={visible} untrusted={untrusted}>
        {resolved => (
          <PartDetailSheetFrame
            visible={visible}
            part={resolved}
            previewed
            untrusted={untrusted}
            onClose={onClose}
            onDismiss={onDismiss}
          />
        )}
      </ToolPartDetailBoundary>
    );
  }
  return (
    <PartDetailSheetFrame
      visible={visible}
      part={part}
      previewed={false}
      untrusted={untrusted}
      onClose={onClose}
      onDismiss={onDismiss}
    />
  );
}

function PartDetailSheetFrame({
  visible,
  part,
  previewed,
  untrusted,
  onClose,
  onDismiss,
}: Readonly<{
  visible: boolean;
  part: Part | null;
  previewed: boolean;
  untrusted: boolean;
  onClose: () => void;
  onDismiss?: () => void;
}>) {
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  const detailTitle = useMemo(
    () => (part ? getPartDetailTitle(part) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the language snapshot is a real input: getPartDetailTitle resolves its copy through i18n, so the title must re-derive when the app language changes
    [part, getLanguageSnapshot()]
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
  const [failedImage, setFailedImage] = useState<FailedImage | null>(null);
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
  const handleImageError = useCallback((partId: string, uri: string) => {
    setFailedImage({ partId, uri });
  }, []);
  const autoFollow = usePartDetailAutoScroll({
    enabled: visible && shouldAutoFollowPartDetail(part),
    resetKey: visible ? 'open' : 'closed',
  });

  const renderBody = (): ReactNode => {
    if (part === null) {
      // The part id no longer resolves in the live messages: the shared state
      // block is the whole body, so it must not sit in a second CenteredState.
      return <VanishedPartState />;
    }
    return (
      <PartDetailSheetBody
        part={part}
        previewed={previewed}
        untrusted={untrusted}
        textMode={textMode}
        trackMonoBlock={trackMonoBlock}
        failedImage={failedImage}
        onImageError={handleImageError}
        autoFollow={autoFollow}
      />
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

function PartDetailSheetBody({
  part,
  previewed,
  untrusted,
  textMode,
  trackMonoBlock,
  failedImage,
  onImageError,
  autoFollow,
}: Readonly<{
  part: Part;
  previewed: boolean;
  untrusted: boolean;
  textMode: MonoScrollTextMode;
  trackMonoBlock: () => () => void;
  failedImage: FailedImage | null;
  onImageError: (partId: string, uri: string) => void;
  autoFollow: ReturnType<typeof usePartDetailAutoScroll>;
}>) {
  const toolPart = isToolPart(part) ? part : null;
  let resultKind: ResultRowsKind | null = null;
  if (
    toolPart &&
    (toolPart.tool === 'glob' || toolPart.tool === 'grep' || toolPart.tool === 'list')
  ) {
    resultKind = toolPart.tool;
  }
  const resultOutput = toolPart?.state.status === 'completed' ? toolPart.state.output : undefined;
  const resultModel = useMemo(
    () => (resultKind && resultOutput ? buildResultRowsModel(resultOutput, resultKind) : undefined),
    [resultKind, resultOutput]
  );
  const isReadTool = toolPart?.tool === 'read';
  const readStatus = toolPart?.state.status;
  const readOutput = toolPart?.state.status === 'completed' ? toolPart.state.output : undefined;
  const readMetadata = toolPart?.state.status === 'completed' ? toolPart.state.metadata : undefined;
  const readMetadataDisplay = readMetadata?.display;
  const readDisplay = useMemo(
    () => {
      if (toolPart?.tool !== 'read') {
        return undefined;
      }
      return resolveReadFileDisplay(toolPart) ?? null;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resolveReadFileDisplay reads only completed status, display metadata and output tracked here
    [isReadTool, readStatus, readMetadataDisplay, readOutput]
  );
  const isTodoTool = toolPart?.tool === 'todoread' || toolPart?.tool === 'todowrite';
  const todoStatus = toolPart?.state.status;
  const todoMetadata =
    toolPart && toolPart.state.status !== 'pending' ? toolPart.state.metadata : undefined;
  const todoMetadataTodos = todoMetadata?.todos;
  const todoInputTodos = toolPart ? toolPartInput(toolPart).todos : undefined;
  const todoOutput = toolPart?.state.status === 'completed' ? toolPart.state.output : undefined;
  const todoModel = useMemo(
    () => {
      if (toolPart?.tool !== 'todoread' && toolPart?.tool !== 'todowrite') {
        return undefined;
      }
      return buildTodoListModel(toolPart);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- buildTodoListModel reads only status, metadata todos, input todos and completed output tracked here
    [isTodoTool, todoStatus, todoMetadataTodos, todoInputTodos, todoOutput]
  );
  const attachmentUri = useToolCardImageUri(part.id, !untrusted);
  const imageFailed =
    failedImage !== null && failedImage.partId === part.id && failedImage.uri === attachmentUri;
  const centered =
    !previewed &&
    shouldCenterPartDetail(part, attachmentUri !== undefined, {
      imageFailed,
      resultModel,
      readDisplay,
      todoModel,
    });
  const sheetContext = useMemo(
    () => ({ mode: textMode, track: trackMonoBlock }),
    [textMode, trackMonoBlock]
  );
  const content = (
    <MonoScrollSheetProvider value={sheetContext}>
      {isToolPart(part) ? (
        <ToolPartDetailBody
          part={part}
          resultModel={resultModel}
          readDisplay={readDisplay}
          todoModel={todoModel}
          imageFailed={imageFailed}
          onImageError={uri => {
            onImageError(part.id, uri);
          }}
        />
      ) : (
        renderPartContent(part)
      )}
    </MonoScrollSheetProvider>
  );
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
      {previewed ? <ToolDetailNotice /> : null}
      {content}
    </ScrollView>
  );
}
