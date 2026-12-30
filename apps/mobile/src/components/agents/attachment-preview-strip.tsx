/* eslint-disable max-lines -- cohesive chip: thumbnail, status overlays, retry/remove controls, viewer, text preview, and reorder drag/actions share one strip component */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type AccessibilityActionEvent,
  type AccessibilityActionInfo,
  type LayoutChangeEvent,
  Platform,
  Pressable,
  ScrollView,
  View,
  type ViewInstance,
} from 'react-native';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import {
  Gesture,
  GestureDetector,
  ScrollView as GestureScrollView,
} from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { File, type FileHandle, FileMode } from 'expo-file-system';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { useActionSheet } from '@expo/react-native-action-sheet';
import { useTranslation } from 'react-i18next';

import { AlertCircle, File as FileIcon, RotateCcw, X } from '@/components/ui/icons';
import { requestA11yFocus } from '@/lib/a11y/announce';
import { TOUCH_TARGET_DP } from '@/lib/a11y/tap-target';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { AttachmentChipErrorBoundary } from '@/components/agents/attachment-chip-error-boundary';

import { Image } from '@/components/ui/image';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useThemedActionSheetOptions } from '@/lib/hooks/use-themed-action-sheet';
import { cn } from '@/lib/utils';
import {
  type AgentAttachment,
  type AttachmentMoveDirection,
} from '@/lib/agent-attachments/use-agent-attachment-upload';
import {
  type AttachmentProgressStore,
  useAttachmentProgress,
} from '@/lib/agent-attachments/attachment-progress-store';
import { describeAttachmentChip } from '@/components/agents/attachment-chip-description';
import { CenteredState } from '@/components/centered-state';
import { ImageViewer } from '@/components/ui/image-viewer';
import { SheetHeader } from '@/components/sheet-header';
import { SelectableText } from '@/components/ui/selectable-text';
import { getShareFailureKind, shareLocalFile } from '@/lib/share-remote-file';
import { assertSurfaceFailureHandled } from '@/lib/surface-feedback';
import { isMarkdownPath } from '@/components/agents/read-tool-markdown';
import { MarkdownText } from '@/components/agents/markdown-text';
import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { getDocumentPreviewTarget, previewLocalDocument } from '@/lib/document-preview';
import {
  prepareMonoScrollContent,
  READ_CODE_CHARACTER_CAP,
} from '@/components/agents/mono-scroll-block-model';

type Props = {
  attachments: AgentAttachment[];
  /**
   * Hook-instance live progress store. When absent, a chip renders the
   * progress carried by its attachment (static fixture attachments).
   */
  progressStore?: AttachmentProgressStore;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  /** Move a chip one position. The composer wires this to `useAgentAttachmentUpload.moveAttachment`. */
  onMove: (id: string, direction: AttachmentMoveDirection) => void;
  /** Reorder a chip by index (drag). The composer wires this to `useAgentAttachmentUpload.reorderAttachments`. */
  onReorder: (fromIndex: number, toIndex: number) => void;
};

/**
 * Remove's visible badge is `h-8 w-8`. NativeWind's rem is 14, so that badge is
 * 28 dp — the minimum a pressable may be — and the slop on every side brings the
 * target to the platform minimum. Read at render time so it follows the
 * platform, never captured once at module load.
 */
const REMOVE_BADGE_DP = 28;

function removeHitSlop() {
  const slop = ((Platform.OS === 'android' ? 48 : REMOVE_BADGE_DP + 16) - REMOVE_BADGE_DP) / 2;
  return { top: slop, bottom: slop, left: slop, right: slop };
}

/**
 * The document chip is 46 px tall so its body — the whole tap target — is the
 * 44 dp minimum after the 1 dp border on each side. The chip surface clips its
 * children, so slop on the body could not grow that target past the surface.
 */
const DOCUMENT_CHIP_SIZE_CLASS = 'w-48';
const DOCUMENT_CHIP_HEIGHT_DP = TOUCH_TARGET_DP + 2;

/** Drag arms only after a long press, so ordinary horizontal scroll still wins. */
const LONG_PRESS_MS = 300;

/** Inter-chip spacing, kept in sync with each chip's `mr-2` class. */
const CHIP_GAP = 8;

/**
 * Map a drag's horizontal translation to a target slot. Walks from the start
 * slot and crosses to the next/previous slot once the finger passes the
 * midpoint between the two chips (half of each width plus the inter-chip gap).
 * Clamped to the list bounds. Pure so both the unit test and the mounted drag
 * test share one deterministic contract.
 */
export function dragTargetIndex(
  startIndex: number,
  widths: number[],
  translationX: number
): number {
  const count = widths.length;
  let target = startIndex;
  if (translationX > 0) {
    let traveled = 0;
    for (let i = startIndex; i < count - 1; i += 1) {
      traveled += (widths[i] ?? 0) / 2 + CHIP_GAP + (widths[i + 1] ?? 0) / 2;
      if (translationX >= traveled) {
        target = i + 1;
      } else {
        break;
      }
    }
  } else if (translationX < 0) {
    let traveled = 0;
    for (let i = startIndex; i > 0; i -= 1) {
      traveled -= (widths[i] ?? 0) / 2 + CHIP_GAP + (widths[i - 1] ?? 0) / 2;
      if (translationX <= traveled) {
        target = i - 1;
      } else {
        break;
      }
    }
  }
  return target;
}

/**
 * A chip's open-as-text/markdown preview. `text` is what the sheet renders —
 * already bounded to `READ_CODE_CHARACTER_CAP`; `isTruncated` says the file
 * continues past what the sheet shows.
 */
type TextPreviewState = {
  mode: 'markdown' | 'text';
  text: string;
  isTruncated: boolean;
};

/**
 * Byte budget for one bounded preview read. UTF-8 encodes a character in at
 * most four bytes, so this many bytes always carry at least
 * `READ_CODE_CHARACTER_CAP` characters when the file is long enough. The
 * budget is bytes because that is what a read can be bounded to; the character
 * cap is applied after the decode.
 */
const PREVIEW_READ_MAX_BYTES = READ_CODE_CHARACTER_CAP * 4;

/**
 * Read an attachment's preview text, bounded by the shared
 * `READ_CODE_CHARACTER_CAP` — a preview is an at-a-glance read, not a file
 * viewer. The known/stored byte size decides the path before anything decodes:
 * at or under the byte budget the file reads whole, so a multi-byte document
 * with fewer characters than the cap still previews in full; over it a bounded
 * prefix is read through a file handle, so a 20 MB text attachment never
 * decodes whole on this path. `File.text()` has no bounded form — it always
 * reads the whole file — so the prefix path is the only way to keep the decode
 * bounded. Whether the decoded text overshoots the character cap, and whether
 * the read stopped at the byte budget, are reported separately.
 */
async function readAttachmentTextPreview(attachment: AgentAttachment): Promise<TextPreviewState> {
  const mode = isMarkdownPath(attachment.filename) ? 'markdown' : 'text';
  const file = new File(attachment.localUri);
  // Restored chips report size 0; fall back to the file's own size so the
  // over-budget path still fires for them.
  const size = attachment.size > 0 ? attachment.size : file.size;
  if (size > PREVIEW_READ_MAX_BYTES) {
    let handle: FileHandle | null = null;
    try {
      handle = file.open(FileMode.ReadOnly);
      // One bounded read at offset 0, in bytes. The decoded prefix holds at
      // most `PREVIEW_READ_MAX_BYTES` characters (single-byte text) and at
      // least `READ_CODE_CHARACTER_CAP` (four-byte text), so the character cap
      // trims the ASCII case and the read already meets it for the widest
      // encoding.
      const bytes = await handle.readBytes(PREVIEW_READ_MAX_BYTES);
      return {
        mode,
        text: new TextDecoder('utf-8', { fatal: false }).decode(bytes),
        isTruncated: true,
      };
    } finally {
      // An unclosed handle can block the file's later delete.
      handle?.close();
    }
  }
  return { mode, text: await file.text(), isTruncated: false };
}

function renderPreviewBody(preview: TextPreviewState) {
  if (preview.mode === 'markdown') {
    return <MarkdownText value={preview.text} />;
  }
  return (
    <SelectableText className="text-sm leading-[1.25rem] text-foreground">
      {preview.text}
    </SelectableText>
  );
}

/**
 * Apply the shared display cap to a preview and fold that cap's own flag into
 * the preview's. One value then drives both the rendered body and the marker:
 * a read that stops at the budget can still decode to more characters than it
 * read (a multi-byte tail), and the cap must never cut the body silently.
 */
function boundPreviewText(preview: TextPreviewState): TextPreviewState {
  const { displayText, isTruncated } = prepareMonoScrollContent(
    preview.text,
    READ_CODE_CHARACTER_CAP
  );
  return {
    mode: preview.mode,
    text: displayText,
    isTruncated: preview.isTruncated || isTruncated,
  };
}

type AttachmentChipProps = {
  attachment: AgentAttachment;
  index: number;
  count: number;
  progressStore?: AttachmentProgressStore;
  /**
   * Chip-scoped controls take the attachment id, so the strip hands out one
   * function for every chip instead of a fresh closure per chip per render
   * (a progress tick would otherwise re-render the whole strip's chips).
   */
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  onMove: (id: string, direction: AttachmentMoveDirection) => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
  getOrderedWidths: () => number[];
  onLayoutWidth: (id: string, width: number) => void;
};

/**
 * Memoized: the strip re-renders on every upload progress tick, and the upload
 * hook replaces only the chip whose state changed, so every other chip's props
 * are unchanged and its render body — the drag gesture, the class merges, the
 * description — must not run again.
 */
const AttachmentChip = memo(function AttachmentChip({
  attachment,
  index,
  count,
  progressStore,
  onRemove,
  onRetry,
  onMove,
  onReorder,
  getOrderedWidths,
  onLayoutWidth,
}: Readonly<AttachmentChipProps>) {
  const colors = useThemeColors();
  const insets = useSafeAreaInsets();
  const themedSheet = useThemedActionSheetOptions();
  const { showActionSheetWithOptions } = useActionSheet();
  const { t } = useTranslation();
  const [viewerVisible, setViewerVisible] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const [textPreview, setTextPreview] = useState<TextPreviewState | null>(null);
  // Latches while a preview read is pending so a repeated tap cannot start a
  // second read (the chip body is tappable throughout the await).
  const textReadInFlightRef = useRef(false);
  // A device with no viewer keeps that verdict for the chip: its sheet drops the
  // preview choice and leaves the text and share choices it always had.
  const [previewUnavailable, setPreviewUnavailable] = useState(false);
  const documentTarget = getDocumentPreviewTarget(attachment.mimeType);
  const isImage = attachment.kind === 'image';
  const isUploading = attachment.status === 'pending' || attachment.status === 'uploading';
  const isErrored = attachment.status === 'error';
  const progress = useAttachmentProgress(progressStore, attachment.id, attachment.progress);
  const description = describeAttachmentChip({
    filename: attachment.filename,
    size: attachment.size,
    status: attachment.status,
    progress,
    terminal: attachment.terminal,
  });

  // The chip body is the single accessible element; focus restoration targets
  // it after a move so VoiceOver/TalkBack stays on the chip that changed slot.
  const bodyRef = useRef<ViewInstance>(null);
  const focusPendingRef = useRef(false);
  const [focusEpoch, setFocusEpoch] = useState(0);

  const requestFocusRestore = useCallback(() => {
    focusPendingRef.current = true;
    setFocusEpoch(epoch => epoch + 1);
  }, []);

  useEffect(() => {
    if (focusPendingRef.current) {
      focusPendingRef.current = false;
      requestA11yFocus(bodyRef);
    }
  }, [focusEpoch]);

  // One drag-slot reorder per long-press gesture. The start index is captured
  // at gesture start; `runOnJS(true)` lets the callbacks call the reorder and
  // focus helpers without a worklet. Built once per chip (and rebuilt only when
  // the slot or a handler identity changes) so another chip's upload progress
  // cannot re-create this chip's native gesture handler.
  const dragStartIndexRef = useRef(index);

  const panGesture = useMemo(
    () =>
      // eslint-disable-next-line new-cap -- RNGH's gesture builder API is Gesture.Pan().
      Gesture.Pan()
        .runOnJS(true)
        .activateAfterLongPress(LONG_PRESS_MS)
        .onStart(() => {
          dragStartIndexRef.current = index;
        })
        .onEnd(event => {
          const startIndex = dragStartIndexRef.current;
          const targetIndex = dragTargetIndex(startIndex, getOrderedWidths(), event.translationX);
          if (targetIndex !== startIndex) {
            onReorder(startIndex, targetIndex);
            requestFocusRestore();
          }
        }),
    [index, getOrderedWidths, onReorder, requestFocusRestore]
  );

  const moveActions: AccessibilityActionInfo[] = [];
  if (index > 0) {
    moveActions.push({
      name: 'moveLeft',
      label: t('agentChat.attachmentPreview.moveLeft', { filename: attachment.filename }),
    });
  }
  if (index < count - 1) {
    moveActions.push({
      name: 'moveRight',
      label: t('agentChat.attachmentPreview.moveRight', { filename: attachment.filename }),
    });
  }

  function handleAccessibilityAction(event: AccessibilityActionEvent) {
    const action = event.nativeEvent.actionName;
    if (action === 'moveLeft') {
      onMove(attachment.id, 'left');
      requestFocusRestore();
    } else if (action === 'moveRight') {
      onMove(attachment.id, 'right');
      requestFocusRestore();
    }
  }

  async function openLocalText() {
    // One read in flight per chip: a repeated tap while the first read is
    // pending starts nothing, so two full-file decodes can never overlap.
    if (textReadInFlightRef.current) {
      return;
    }
    textReadInFlightRef.current = true;
    try {
      const preview = await readAttachmentTextPreview(attachment);
      setTextPreview(preview);
    } catch {
      announcingToast.error(t('agentChat.attachmentPreview.openFailedRetry'));
    } finally {
      textReadInFlightRef.current = false;
    }
  }

  async function shareUnknown() {
    try {
      await shareLocalFile(attachment.localUri, { mimeType: attachment.mimeType });
    } catch (error: unknown) {
      const kind = getShareFailureKind(error);
      switch (kind) {
        case 'sharing-unavailable': {
          announcingToast.error(t('agentChat.filePart.sharingUnavailable'));
          return;
        }
        case 'file-unavailable': {
          announcingToast.error(t('common.fileUnavailable'));
          return;
        }
        case 'retry': {
          announcingToast.error(t('agentChat.filePart.shareFailedRetry'));
          return;
        }
        case 'general': {
          announcingToast.error(t('agentChat.filePart.shareFailed'));
          return;
        }
        default: {
          assertSurfaceFailureHandled(kind);
        }
      }
    }
  }

  async function previewDocument() {
    const outcome = await previewLocalDocument({
      key: attachment.id,
      uri: attachment.localUri,
      mimeType: attachment.mimeType,
      filename: attachment.filename,
    });
    if (outcome === 'unavailable') {
      setPreviewUnavailable(true);
      announcingToast.error(t('agentChat.filePart.previewUnavailable'));
    } else if (outcome === 'failed') {
      announcingToast.error(t('agentChat.attachmentPreview.openFailedRetry'));
    }
  }

  function handleOpen() {
    if (attachment.kind === 'image') {
      setViewerVisible(true);
      return;
    }
    if (isMarkdownPath(attachment.filename)) {
      void openLocalText();
      return;
    }
    const offerPreview = documentTarget !== null && !previewUnavailable;
    const previewIndex = offerPreview ? 0 : -1;
    const textIndex = previewIndex + 1;
    const shareIndex = textIndex + 1;
    const cancelIndex = shareIndex + 1;
    showActionSheetWithOptions(
      {
        ...themedSheet,
        options: [
          ...(offerPreview ? [t('agentChat.filePart.preview', { name: attachment.filename })] : []),
          t('agentChat.filePart.openAsText'),
          t('agentChat.filePart.openInExternalApp'),
          t('common.cancel'),
        ],
        cancelButtonIndex: cancelIndex,
      },
      optionIndex => {
        if (optionIndex === previewIndex) {
          void previewDocument();
        } else if (optionIndex === textIndex) {
          void openLocalText();
        } else if (optionIndex === shareIndex) {
          void shareUnknown();
        }
      }
    );
  }

  const accessibilityValue =
    isUploading && progress !== null
      ? { min: 0, max: 100, now: Math.round(progress * 100) }
      : undefined;
  const accessibilityState = isUploading && progress === null ? { busy: true } : undefined;

  const imageThumbnail = imageFailed ? (
    <View className="h-full w-full items-center justify-center">
      <AlertCircle size={20} color={colors.mutedForeground} />
    </View>
  ) : (
    <Image
      source={{ uri: attachment.localUri }}
      className="h-full w-full"
      contentFit="cover"
      transition={0}
      allowDownscaling
      recyclingKey={attachment.id}
      cachePolicy="memory"
      onError={() => {
        setImageFailed(true);
      }}
    />
  );

  const bodyContent = (
    // Visual descendants are excluded from the accessibility tree so
    // the body stays the single announced element: the nested Texts,
    // the decorative thumbnail, and the uploading ActivityIndicator
    // must never surface as duplicate nodes.
    <View
      className="h-full w-full"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {isImage ? (
        imageThumbnail
      ) : (
        <View
          className={cn(
            'h-full w-full flex-row items-center gap-2',
            // Row 3.3: the Retry control sits in the bottom-start corner, so
            // the retryable chip's file content shifts start-ward of its badge
            // instead of being hidden underneath it. A chip without Retry keeps
            // the symmetric `px-2` row inset.
            description.showRetry ? 'ps-10 pe-2' : 'px-2'
          )}
        >
          {isErrored ? (
            <AlertCircle size={14} color={colors.destructive} />
          ) : (
            <FileIcon size={14} color={colors.mutedForeground} />
          )}
          {/* The text column reserves the Remove badge's own width (`pe-8`) so
              both lines ellipsize before the absolutely positioned badge. The
              reserve rides here, not on the row, because the row's opposite
              insets stay equal; the badge box itself is unchanged. Removing it
              puts the filename back under the control. */}
          <View className={cn('min-w-0 flex-1', description.showRemove && 'pe-8')}>
            {/* The filename loses its middle, so the name's start and the file
                type both stay readable. A tail ellipsis drops the extension
                and leaves similar names of one type indistinguishable. */}
            <Text className="text-xs text-foreground" numberOfLines={1} ellipsizeMode="middle">
              {description.filename}
            </Text>
            <Text numberOfLines={1} variant="caption">
              {description.message ??
                (description.progressText === ''
                  ? description.sizeText
                  : `${description.sizeText} · ${description.progressText}`)}
            </Text>
          </View>
        </View>
      )}

      {isImage && isUploading ? (
        <View className="absolute inset-0 items-center justify-center bg-[#0000004D]">
          <ActivityIndicator size="small" color={colors.foreground} />
        </View>
      ) : null}

      {isImage && isErrored ? (
        <View className="absolute inset-0 items-center justify-center bg-[#0000004D]">
          <AlertCircle size={20} color="white" />
        </View>
      ) : null}
    </View>
  );

  // The sheet renders this, not the raw read: the body is always capped and the
  // marker reflects either reason the shown text stops short. Memoized on the
  // read's own value, because a fresh 50k-character slice each render would
  // make the markdown body re-parse when an unrelated chip re-renders.
  const boundedPreview = useMemo(
    () => (textPreview === null ? null : boundPreviewText(textPreview)),
    [textPreview]
  );

  return (
    <>
      {/* Outer wrapper keeps the strip's horizontal spacing (mr-2) and anchors
          the absolute Retry/Remove controls. It has NO overflow-hidden, so a
          parent never clips the controls' hitSlop; the rounded-image clipping
          lives on the surface view below, which is not their ancestor. Each
          control keeps its full platform-minimum effective target at runtime. */}
      <GestureDetector gesture={panGesture}>
        <View
          className="relative mr-2"
          collapsable={false}
          onLayout={(event: LayoutChangeEvent) => {
            onLayoutWidth(attachment.id, event.nativeEvent.layout.width);
          }}
        >
          {/* Chip surface — the single accessible element describing the
              attachment. The container above stays non-accessible so the sibling
              Retry and Remove controls are individually reachable instead of
              being shadowed by an accessible parent. */}
          <View
            className={cn(
              'overflow-hidden rounded-lg border border-border',
              isImage ? 'h-16 w-20' : DOCUMENT_CHIP_SIZE_CLASS,
              description.showRetry && 'border-destructive',
              isErrored && !description.showRetry && 'border-danger-tile-border'
            )}
            style={isImage ? undefined : { height: DOCUMENT_CHIP_HEIGHT_DP }}
          >
            {description.showRetry ? (
              // A retryable chip keeps the body as a non-interactive View: the
              // full-chip Retry overlay below is the tap target.
              <View
                ref={bodyRef}
                className="h-full w-full"
                accessible
                accessibilityLabel={description.accessibilityLabel}
                accessibilityRole={isUploading ? 'progressbar' : undefined}
                accessibilityValue={accessibilityValue}
                accessibilityState={accessibilityState}
                accessibilityActions={moveActions.length > 0 ? moveActions : undefined}
                onAccessibilityAction={handleAccessibilityAction}
              >
                {bodyContent}
              </View>
            ) : (
              // A non-retryable chip body opens the file on tap.
              <Pressable
                ref={bodyRef}
                className="h-full w-full active:opacity-70"
                accessible
                onPress={handleOpen}
                accessibilityLabel={description.accessibilityLabel}
                accessibilityRole="button"
                accessibilityValue={accessibilityValue}
                accessibilityState={accessibilityState}
                accessibilityActions={moveActions.length > 0 ? moveActions : undefined}
                onAccessibilityAction={handleAccessibilityAction}
              >
                {bodyContent}
              </Pressable>
            )}
          </View>

          {/* Retry covers the whole chip, restoring the tap-anywhere target a
              failed chip has always had, while staying a SIBLING of the surface and
              of Remove — nesting it as their parent would shadow both for assistive
              technology. It renders before Remove, so Remove wins the overlap. The
              badge is the visible affordance; the content is padded clear of it. */}
          {description.showRetry ? (
            <Pressable
              onPress={() => {
                onRetry(attachment.id);
              }}
              className="absolute inset-0 items-start justify-end p-1 active:opacity-70"
              accessibilityRole="button"
              accessibilityLabel={t('agentChat.attachmentPreview.retryUploading', {
                filename: attachment.filename,
              })}
            >
              <View className="h-7 w-7 items-center justify-center rounded-full bg-secondary">
                <RotateCcw size={14} color={colors.foreground} />
              </View>
            </Pressable>
          ) : null}

          {description.showRemove ? (
            // The badge rides in a full-surface row so it centers on the chip's
            // height in both shapes — the 46 dp document chip and the 64 dp
            // image thumbnail — instead of pinning to a corner. `box-none`
            // leaves the chip body's tap target whole; only the badge itself
            // takes a touch. Its `pe-2` end inset matches the content's own
            // `ps-2` inner inset, so the badge clears the surface's rounded
            // corner, and the text column reserves the badge's width
            // (`pe-8`) so no filename runs underneath it.
            <View
              className="absolute inset-0 items-end justify-center pe-2"
              pointerEvents="box-none"
            >
              <Pressable
                onPress={() => {
                  onRemove(attachment.id);
                }}
                hitSlop={removeHitSlop()}
                className="h-8 w-8 items-center justify-center rounded-full bg-secondary active:opacity-70"
                accessibilityRole="button"
                accessibilityLabel={t('agentChat.attachmentPreview.removeAttachment', {
                  filename: attachment.filename,
                })}
              >
                <X size={14} color={colors.foreground} />
              </Pressable>
            </View>
          ) : null}
        </View>
      </GestureDetector>

      {viewerVisible ? (
        <ImageViewer
          visible={viewerVisible}
          uri={attachment.localUri}
          filename={attachment.filename}
          onClose={() => {
            setViewerVisible(false);
          }}
        />
      ) : null}

      {boundedPreview !== null ? (
        <SessionPageSheet
          dismissible
          visible
          onClose={() => {
            setTextPreview(null);
          }}
        >
          <SheetHeader
            title={attachment.filename}
            titleEllipsis="middle"
            onDone={() => {
              setTextPreview(null);
            }}
            doneLabel={t('common.done')}
            topInset="ios-page-sheet"
          />
          {boundedPreview.text === '' ? (
            <CenteredState>
              <Text variant="caption" className="px-4 text-center">
                {t('agentChat.filePart.fileEmpty')}
              </Text>
            </CenteredState>
          ) : (
            <>
              {boundedPreview.isTruncated ? (
                // Above the body, not after it: a 50k-character preview never
                // scrolls to a trailing marker in practice, so the notice the
                // reader needs has to be visible on the first paint.
                <Text
                  accessibilityLabel={t('common.contentTruncated')}
                  variant="caption"
                  className="px-4 pb-1"
                >
                  {t('common.truncated')}
                </Text>
              ) : null}
              <ScrollView
                className="flex-1"
                contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}
              >
                {renderPreviewBody(boundedPreview)}
              </ScrollView>
              <View style={{ height: insets.bottom }} className="bg-background" />
            </>
          )}
        </SessionPageSheet>
      ) : null}
    </>
  );
});

export function AttachmentPreviewStrip({
  attachments,
  progressStore,
  onRemove,
  onRetry,
  onMove,
  onReorder,
}: Readonly<Props>) {
  // Per-chip measured widths keyed by id, so a drag can map its translation to
  // a target slot even when image (w-20) and document (w-48) chips interleave.
  const chipWidthsRef = useRef<Record<string, number>>({});
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  // The caller's controls change identity whenever the chip list does — the
  // upload hook rebuilds `retryAttachment` on every attachment change — so the
  // chips take these lifetime-stable dispatchers instead and read the current
  // control at call time, the same way `attachmentsRef` tracks the current list.
  // Without it a progress tick for one file would hand every memoized chip a new
  // prop and re-render the whole strip.
  const handlersRef = useRef({ onRemove, onRetry, onMove, onReorder });
  handlersRef.current = { onRemove, onRetry, onMove, onReorder };

  const recordChipWidth = useCallback((id: string, width: number) => {
    chipWidthsRef.current[id] = width;
  }, []);

  const removeChip = useCallback((id: string) => {
    handlersRef.current.onRemove(id);
  }, []);

  const retryChip = useCallback((id: string) => {
    handlersRef.current.onRetry(id);
  }, []);

  const moveChip = useCallback((id: string, direction: AttachmentMoveDirection) => {
    handlersRef.current.onMove(id, direction);
  }, []);

  const reorderChips = useCallback((fromIndex: number, toIndex: number) => {
    handlersRef.current.onReorder(fromIndex, toIndex);
  }, []);

  const getOrderedWidths = useCallback(
    () => attachmentsRef.current.map(item => chipWidthsRef.current[item.id] ?? 0),
    []
  );

  if (attachments.length === 0) {
    return null;
  }
  return (
    <GestureScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      className="mb-2"
      // pl-3 matches the composer toolbar's px-3 so the first thumbnail's
      // left edge lines up with the mode/model chips. No right padding: each
      // chip carries its own mr-2 and the scroll container clips at the edge.
      contentContainerClassName="items-center pl-3"
      keyboardShouldPersistTaps="handled"
    >
      {attachments.map((attachment, index) => (
        <AttachmentChipErrorBoundary
          key={attachment.id}
          attachmentId={attachment.id}
          filename={attachment.filename}
          onRemove={removeChip}
        >
          <AttachmentChip
            attachment={attachment}
            index={index}
            count={attachments.length}
            progressStore={progressStore}
            onRemove={removeChip}
            onRetry={retryChip}
            onMove={moveChip}
            onReorder={reorderChips}
            getOrderedWidths={getOrderedWidths}
            onLayoutWidth={recordChipWidth}
          />
        </AttachmentChipErrorBoundary>
      ))}
    </GestureScrollView>
  );
}
