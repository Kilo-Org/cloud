/* eslint-disable max-lines -- cohesive renderer: image viewer, preview modal, and file:///data:/http(s) resolve+share paths share one component */
import { useActionSheet } from '@expo/react-native-action-sheet';
import { type FilePart } from '@kilocode/cloud-agent-sdk';
import { File } from 'expo-file-system';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { toast } from 'sonner-native';

import { CenteredState } from '@/components/centered-state';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { ImageViewer } from '@/components/ui/image-viewer';
import { AlertCircle, File as FileIcon, Share } from '@/components/ui/icons';
import { Image } from '@/components/ui/image';
import { Text } from '@/components/ui/text';
import { ICON_TARGET_BOX_CLASS, STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { stripDataUrlBase64Prefix } from '@/lib/base64-data-url';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useThemedActionSheetOptions } from '@/lib/hooks/use-themed-action-sheet';
import { getDocumentPreviewTarget, previewRemoteDocument } from '@/lib/document-preview';
import { cn } from '@/lib/utils';
import {
  downloadRemoteFile,
  getSafeCacheFilename,
  getShareFailureKind,
  shareLocalFile,
} from '@/lib/share-remote-file';
import { assertSurfaceFailureHandled } from '@/lib/surface-feedback';
import { registerTempFile } from '@/lib/temp-file-registry';
import { isAllowedArtifactUrl } from '@/lib/url-authority';

import { ChatMarkdownText } from './chat-markdown-text';
import { getFilePartAccessibilityLabel, getFilePartKind } from './file-part-preview';
import {
  captureFilePartCacheFence,
  deleteFilePartCacheFile,
  downloadFilePartCacheFile,
  FILE_PART_CACHE_DIR_NAME,
  isFilePartCacheFenceCurrent,
  releaseFilePartCacheFile,
  runFencedFilePartCacheShare,
  scopedFilePartCacheId,
  writeFilePartCacheData,
} from './file-part-cache-storage';
import {
  canonicalPreviewUrl,
  evictPreviewCopy,
  findPreviewCopy,
  previewCopyFilenameId,
  type PreviewCopyFilenameScope,
  storePreviewCopy,
} from './file-part-preview-cache';
import { SessionPageSheet } from './session-page-sheet';
import { refreshFilePartUrl, useResolvedFilePartUrl } from './file-part-url-resolver';
import { useIsUntrustedTranscript } from './untrusted-transcript-context';

function isCurrentAuthFence(epoch: number): boolean {
  return isCurrentAuthEpoch(epoch) && !isSignOutActive();
}

/** 16:9 surface for an inline video part, matching the image part's frame. */
const VIDEO_STYLE = { width: '100%', aspectRatio: 16 / 9 } as const;

class AuthEpochChangedError extends Error {
  constructor() {
    super('auth-epoch-changed');
    this.name = 'AuthEpochChangedError';
  }
}

function deleteQuietly(file: { delete: () => void; uri?: string }): void {
  try {
    file.delete();
  } catch {
    // Best-effort: the copy belongs to an account that is already gone.
  }
  if (file.uri !== undefined) {
    releaseFilePartCacheFile(file.uri);
  }
}

/**
 * Cache name scoped to the auth epoch so a stale operation from a signed-out
 * account can never delete the replacement a later session wrote for the same
 * part id and filename.
 */
// eslint-disable-next-line max-params -- part identity, auth epoch, copy scope and storage generation are independent filename inputs
function cacheFilenameForPart(
  part: Pick<FilePart, 'id' | 'mime' | 'filename'>,
  epoch: number,
  scope: boolean | PreviewCopyFilenameScope,
  generation = 0
): string {
  return getSafeCacheFilename({
    id: scopedFilePartCacheId(previewCopyFilenameId(part.id, epoch, scope), generation),
    filename: part.filename ?? 'file',
  });
}

let shareTransferToken = 0;

function nextShareTransferToken(): string {
  shareTransferToken += 1;
  return `${shareTransferToken.toString(36)}${Date.now().toString(36)}`;
}

/** Every share attempt gets its own path so a second share of the same part
 *  never rewrites the copy whose URI the first share handed to a receiving app. */
function shareCacheFilenameForPart({
  part,
  epoch,
  untrusted,
  attempt,
  generation,
}: {
  part: Pick<FilePart, 'id' | 'mime' | 'filename'>;
  epoch: number;
  untrusted: boolean;
  attempt: string;
  generation: number;
}): string {
  const id = scopedFilePartCacheId(previewCopyFilenameId(part.id, epoch, untrusted), generation);
  return getSafeCacheFilename({
    id: `${id}-s${attempt}`,
    filename: part.filename ?? 'file',
  });
}

/** Write a base64 `data:` payload to the cache and return the file. */
// eslint-disable-next-line max-params -- preserves the renderer's existing url/part/untrusted/epoch call shape
async function writeDataUrlToCache(
  url: string,
  part: Pick<FilePart, 'id' | 'mime' | 'filename'>,
  untrusted = false,
  epoch = currentAuthEpoch()
): Promise<File> {
  if (!isCurrentAuthFence(epoch)) {
    throw new AuthEpochChangedError();
  }
  const payload = stripDataUrlBase64Prefix(url, part.mime);
  if (payload === undefined) {
    throw new Error('decode-failed');
  }
  const result = await writeFilePartCacheData({
    base64: payload,
    fence: captureFilePartCacheFence(epoch),
    registerTemp: true,
    cacheFilename: generation => cacheFilenameForPart(part, epoch, untrusted, generation),
  });
  if (result.status === 'stale') {
    throw new AuthEpochChangedError();
  }
  return result.file;
}

/** Resolve the file text for a preview, keeping the file for a later share. */
async function resolveFileText(
  url: string,
  part: Pick<FilePart, 'id' | 'mime' | 'filename'>,
  untrusted = false
) {
  const epoch = currentAuthEpoch();
  if (!isCurrentAuthFence(epoch)) {
    throw new AuthEpochChangedError();
  }
  if (url.startsWith('file://')) {
    // This URI is a `file://` copy owned by `file-part-cache`; leave its
    // lifecycle to that cache instead of enrolling it in the temp reaper.
    const text = await new File(url).text();
    if (!isCurrentAuthFence(epoch)) {
      throw new AuthEpochChangedError();
    }
    return text;
  }

  if (url.startsWith('data:')) {
    const file = await writeDataUrlToCache(url, part, untrusted, epoch);
    if (!isCurrentAuthFence(epoch)) {
      deleteFilePartCacheFile(file);
      throw new AuthEpochChangedError();
    }
    try {
      const text = await file.text();
      if (!isCurrentAuthFence(epoch)) {
        deleteFilePartCacheFile(file);
        throw new AuthEpochChangedError();
      }
      return text;
    } catch (error) {
      if (!isCurrentAuthFence(epoch)) {
        deleteFilePartCacheFile(file);
        if (error instanceof AuthEpochChangedError) {
          throw error;
        }
        throw new AuthEpochChangedError();
      }
      throw error;
    }
  }

  const cacheInput = { partId: part.id, url, epoch, untrusted };
  const cached = isAllowedArtifactUrl(url) ? findPreviewCopy(cacheInput) : undefined;
  if (cached !== undefined) {
    let cachedText: string | undefined = undefined;
    try {
      cachedText = await cached.file.text();
    } catch (error) {
      evictPreviewCopy(cached.key);
      if (!isCurrentAuthFence(epoch)) {
        throw error instanceof AuthEpochChangedError ? error : new AuthEpochChangedError();
      }
      if (error instanceof AuthEpochChangedError) {
        throw error;
      }
      // Unreadable cached copy: fall back to downloading a fresh one.
    }
    if (cachedText !== undefined) {
      if (!isCurrentAuthFence(epoch)) {
        evictPreviewCopy(cached.key);
        throw new AuthEpochChangedError();
      }
      registerTempFile(cached.file.uri);
      return cachedText;
    }
  }

  const downloaded = await downloadFilePartCacheFile({
    fence: captureFilePartCacheFence(epoch),
    cacheFilename: generation =>
      cacheFilenameForPart(
        part,
        epoch,
        { untrusted, canonicalUrl: canonicalPreviewUrl(url) },
        generation
      ),
    download: ({ cacheFilename }) =>
      downloadRemoteFile({
        url,
        cacheDirectoryName: FILE_PART_CACHE_DIR_NAME,
        cacheFilename,
        isAllowedUrl: isAllowedArtifactUrl,
      }),
  });
  if (downloaded.status === 'stale') {
    throw new AuthEpochChangedError();
  }
  const local = downloaded.file;
  if (!isCurrentAuthFence(epoch)) {
    deleteQuietly(local);
    throw new AuthEpochChangedError();
  }
  try {
    const text = await new File(local.uri).text();
    if (!isCurrentAuthFence(epoch)) {
      deleteQuietly(local);
      throw new AuthEpochChangedError();
    }
    registerTempFile(local.uri);
    if (isAllowedArtifactUrl(url)) {
      storePreviewCopy(cacheInput, local.uri);
    }
    return text;
  } catch (error) {
    deleteQuietly(local);
    if (!isCurrentAuthFence(epoch) && !(error instanceof AuthEpochChangedError)) {
      throw new AuthEpochChangedError();
    }
    throw error;
  }
}

/** Share a FilePart, materializing a `data:` URL or downloading an `http(s)` URL. */
async function shareFilePart(url: string, part: FilePart, untrusted = false): Promise<void> {
  const epoch = currentAuthEpoch();
  if (!isCurrentAuthFence(epoch)) {
    throw new AuthEpochChangedError();
  }
  if (url.startsWith('file://')) {
    const outcome = await shareLocalFile(url, { mimeType: part.mime });
    if (outcome === 'cancelled') {
      throw new AuthEpochChangedError();
    }
    return;
  }
  if (url.startsWith('data:')) {
    let file: File | undefined = undefined;
    try {
      file = await writeDataUrlToCache(url, part, untrusted, epoch);
      if (!isCurrentAuthFence(epoch)) {
        deleteFilePartCacheFile(file);
        throw new AuthEpochChangedError();
      }
      const outcome = await shareLocalFile(file.uri, { mimeType: part.mime });
      if (outcome === 'cancelled') {
        deleteFilePartCacheFile(file);
        throw new AuthEpochChangedError();
      }
    } catch (error) {
      if (
        file !== undefined &&
        !isCurrentAuthFence(epoch) &&
        !(error instanceof AuthEpochChangedError)
      ) {
        deleteFilePartCacheFile(file);
      }
      throw error;
    }
    return;
  }
  const fence = captureFilePartCacheFence(epoch);
  const attempt = nextShareTransferToken();
  const shared = await runFencedFilePartCacheShare({ fence }, async () => {
    const cached = isAllowedArtifactUrl(url)
      ? findPreviewCopy({ partId: part.id, url, epoch, untrusted })
      : undefined;
    if (cached !== undefined) {
      try {
        const outcome = await shareLocalFile(cached.file.uri, { mimeType: part.mime });
        if (outcome === 'cancelled') {
          return 'stale' as const;
        }
        registerTempFile(cached.file.uri);
        if (!isFilePartCacheFenceCurrent(fence)) {
          return 'stale' as const;
        }
        return 'shared' as const;
      } catch (error) {
        if (!isFilePartCacheFenceCurrent(fence)) {
          return 'stale' as const;
        }
        throw error;
      }
    }
    const downloaded = await downloadFilePartCacheFile({
      fence,
      cacheFilename: generation =>
        shareCacheFilenameForPart({ part, epoch, untrusted, attempt, generation }),
      download: ({ cacheFilename }) =>
        downloadRemoteFile({
          url,
          cacheDirectoryName: FILE_PART_CACHE_DIR_NAME,
          cacheFilename,
          isAllowedUrl: isAllowedArtifactUrl,
        }),
    });
    if (downloaded.status === 'stale') {
      return 'stale' as const;
    }
    const file = downloaded.file;
    try {
      const outcome = await shareLocalFile(file.uri, { mimeType: part.mime });
      if (outcome === 'cancelled') {
        deleteQuietly(file);
        return 'stale' as const;
      }
      // The receiving app reads the URI lazily after the sheet closes, so a
      // completed share keeps the copy and hands it to the temp reaper even if
      // the account fence moved while the sheet was open.
      registerTempFile(file.uri);
      if (!isFilePartCacheFenceCurrent(fence)) {
        return 'stale' as const;
      }
      return 'shared' as const;
    } catch (error) {
      deleteQuietly(file);
      if (!isFilePartCacheFenceCurrent(fence)) {
        return 'stale' as const;
      }
      throw error;
    }
  });
  if (shared.status === 'stale' || shared.value === 'stale') {
    throw new AuthEpochChangedError();
  }
}

type FilePartRendererProps = {
  part: FilePart;
  onLongPress?: () => void;
};

type PreviewMode = 'markdown' | 'text';

export function FilePartRenderer({ part, onLongPress }: Readonly<FilePartRendererProps>) {
  const colors = useThemeColors();
  const untrusted = useIsUntrustedTranscript();
  const { t } = useTranslation();
  const themedSheet = useThemedActionSheetOptions();
  const { showActionSheetWithOptions } = useActionSheet();

  const resolved = useResolvedFilePartUrl(part);
  const url = resolved.status === 'ready' ? resolved.url : undefined;
  const kind = getFilePartKind({ mime: part.mime, filename: part.filename });

  const [viewerVisible, setViewerVisible] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  // Reset a prior image error in render when the URL changes. A successful
  // renew writes a NEW signed URL; the reset must land in the same commit so
  // the refreshed image, not the retry chip, renders (and no open viewer is
  // unmounted). A failed renew keeps the same URL, so `imageFailed` survives
  // and the retry chip stays until a new URL lands.
  const [previousUrl, setPreviousUrl] = useState(url);
  if (url !== previousUrl) {
    setPreviousUrl(url);
    setImageFailed(false);
  }
  const [preview, setPreview] = useState<PreviewMode | null>(null);
  const [sharing, setSharing] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  // A device with no viewer keeps that verdict for the part: the sheet drops the
  // preview choice and leaves the text and share choices it always had.
  const [previewUnavailable, setPreviewUnavailable] = useState(false);
  const documentTarget = getDocumentPreviewTarget(part.mime);

  const viewerVisibleRef = useRef(viewerVisible);
  const previewRef = useRef(preview);

  useEffect(() => {
    viewerVisibleRef.current = viewerVisible;
  }, [viewerVisible]);

  useEffect(() => {
    previewRef.current = preview;
  }, [preview]);

  async function handleShare() {
    if (!url) {
      return;
    }
    const epoch = currentAuthEpoch();
    setSharing(true);
    setShareError(null);
    try {
      await shareFilePart(url, part, untrusted);
      if (!isCurrentAuthFence(epoch)) {
        return;
      }
    } catch (error: unknown) {
      if (!isCurrentAuthFence(epoch) || error instanceof AuthEpochChangedError) {
        return;
      }
      const failureKind = getShareFailureKind(error);
      let message = t('agentChat.filePart.shareFailed');
      switch (failureKind) {
        case 'sharing-unavailable': {
          message = t('agentChat.filePart.sharingUnavailable');
          break;
        }
        case 'file-unavailable': {
          message = t('common.fileUnavailable');
          break;
        }
        case 'retry': {
          message = t('agentChat.filePart.shareFailedRetry');
          break;
        }
        case 'general': {
          // The generic copy is already set: this failure judged nothing else.
          break;
        }
        default: {
          assertSurfaceFailureHandled(failureKind);
        }
      }
      if (viewerVisibleRef.current || previewRef.current) {
        setShareError(message);
      } else {
        toast.error(message);
      }
    } finally {
      if (isCurrentAuthEpoch(epoch)) {
        setSharing(false);
      }
    }
  }

  function openViewer() {
    setShareError(null);
    setViewerVisible(true);
  }

  function closeViewer() {
    setShareError(null);
    setViewerVisible(false);
  }

  function openPreview(mode: PreviewMode) {
    setShareError(null);
    setPreview(mode);
  }

  function closePreview() {
    setShareError(null);
    setPreview(null);
  }

  async function handlePreviewDocument() {
    if (!url) {
      return;
    }
    const epoch = currentAuthEpoch();
    setPreviewing(true);
    try {
      const outcome = await previewRemoteDocument({
        key: part.id,
        url,
        mimeType: part.mime,
        filename: part.filename,
        untrusted,
      });
      if (!isCurrentAuthFence(epoch)) {
        return;
      }
      if (outcome === 'unavailable') {
        setPreviewUnavailable(true);
        toast.error(t('agentChat.filePart.previewUnavailable'));
      } else if (outcome === 'file-unavailable') {
        toast.error(t('common.fileUnavailable'));
      } else if (outcome === 'failed') {
        toast.error(t('agentChat.filePart.couldNotLoadFileRetry'));
      }
    } catch (error) {
      if (!isCurrentAuthFence(epoch)) {
        return;
      }
      throw error;
    } finally {
      if (isCurrentAuthEpoch(epoch)) {
        setPreviewing(false);
      }
    }
  }

  function handleChipTap() {
    if (url) {
      if (kind === 'markdown') {
        openPreview('markdown');
        return;
      }
      const offerPreview = documentTarget !== null && !previewUnavailable;
      const previewIndex = offerPreview ? 0 : -1;
      const textIndex = previewIndex + 1;
      const shareIndex = textIndex + 1;
      const cancelIndex = shareIndex + 1;
      const options = [
        ...(offerPreview
          ? [
              // i18n-dup-ok: this label is the document chip's action, and the
              // markdown chip reuses it as its accessibility label.
              t('agentChat.filePart.preview', {
                name: part.filename ?? t('common.file'),
              }),
            ]
          : []),
        t('agentChat.filePart.openAsText'),
        t('agentChat.filePart.openInExternalApp'),
        t('common.cancel'),
      ];
      const sheetEpoch = currentAuthEpoch();
      showActionSheetWithOptions(
        {
          ...themedSheet,
          options,
          cancelButtonIndex: cancelIndex,
        },
        index => {
          if (!isCurrentAuthFence(sheetEpoch)) {
            return;
          }
          if (index === undefined || index === cancelIndex) {
            return;
          }
          if (index === previewIndex) {
            void handlePreviewDocument();
          } else if (index === textIndex) {
            openPreview('text');
          } else if (index === shareIndex) {
            void handleShare();
          }
        }
      );
      return;
    }
    if (resolved.status === 'resolving') {
      // A markdown chip tapped while the presign is in flight opens the
      // modal as soon as the URL lands; the modal render is gated on `url`.
      if (kind === 'markdown') {
        openPreview('markdown');
      }
      return;
    }
    if (resolved.status === 'error') {
      resolved.retry?.();
      toast.error(t('agentChat.filePart.couldNotLoadFileRetry'));
      return;
    }
    toast.error(t('agentChat.filePart.previewUnavailable'));
  }

  // A markdown tap during the presign sets `preview` before the URL lands.
  // If the presign then fails, surface the failure instead of a silent no-op.
  useEffect(() => {
    if (preview !== null && resolved.status === 'error') {
      toast.error(t('agentChat.filePart.couldNotLoadFileRetry'));
      closePreview();
    }
  }, [preview, resolved.status, t]);

  if (kind === 'image') {
    if (url) {
      // Show the retry chip while the image is failed and the viewer is closed.
      // A renew must not hide the chip: `imageFailed` stays set until a NEW URL
      // lands (the render-phase reset above), so the failed UI persists through
      // a retry tap or a 30s sweep and clears atomically on success. An open
      // viewer must stay mounted.
      if (imageFailed && !viewerVisible) {
        return (
          <Pressable
            onLongPress={onLongPress}
            onPress={() => {
              if (untrusted || !resolved.attachmentRef) {
                setImageFailed(false);
                return;
              }
              const epoch = currentAuthEpoch();
              void (async () => {
                const ok = await refreshFilePartUrl(part.id);
                if (ok && isCurrentAuthFence(epoch)) {
                  setImageFailed(false);
                }
              })();
            }}
            className="my-1 flex-row items-center gap-2 rounded-md bg-neutral-100 px-3 py-2 active:opacity-80 dark:bg-neutral-900"
            accessibilityRole="button"
            accessibilityLabel={t('agentChat.filePart.imageUnavailableRetry')}
          >
            <AlertCircle size={14} color={colors.mutedForeground} />
            <Text className="text-xs text-muted-foreground">{t('common.imageUnavailable')}</Text>
          </Pressable>
        );
      }
      return (
        <>
          <Pressable
            onLongPress={onLongPress}
            onPress={openViewer}
            className="my-1 overflow-hidden rounded-lg active:opacity-80"
            accessibilityRole="button"
            accessibilityLabel={getFilePartAccessibilityLabel('image', part.filename)}
          >
            <Image
              source={{ uri: url }}
              cachePolicy="memory"
              transition={0}
              className="aspect-video w-full"
              contentFit="contain"
              accessible
              accessibilityRole="image"
              accessibilityLabel={
                part.filename
                  ? t('agentChat.filePart.imageOutputWithFilename', { filename: part.filename })
                  : t('agentChat.filePart.imageOutput')
              }
              onError={() => {
                // Record the failure: `imageFailed` stays set until the URL
                // changes, so the retry chip persists through a renew and
                // clears atomically when a fresh signed URL lands.
                setImageFailed(true);
              }}
            />
            {part.filename ? (
              <Text className="mt-1 text-xs text-muted-foreground">{part.filename}</Text>
            ) : null}
          </Pressable>
          {viewerVisible && (
            <ImageViewer
              visible={viewerVisible}
              uri={url}
              // i18n-dup-ok: prReview.overview.file_* is a numeral count unit ('1 file'),
              // which languages inflect by number; this key is the standalone noun label.
              filename={part.filename ?? t('common.file')}
              onShare={() => {
                void handleShare();
              }}
              sharing={sharing}
              shareError={shareError}
              onClose={closeViewer}
            />
          )}
        </>
      );
    }
    if (resolved.status === 'resolving') {
      return (
        <View
          className="my-1 flex-row items-center gap-2 rounded-md bg-neutral-100 px-3 py-2 dark:bg-neutral-900"
          accessibilityLabel={t('agentChat.filePart.loadingImage')}
        >
          <ActivityIndicator size="small" />
          <Text className="text-xs text-muted-foreground">
            {t('agentChat.filePart.loadingImage')}
          </Text>
        </View>
      );
    }
    if (resolved.status === 'error') {
      return (
        <Pressable
          onLongPress={onLongPress}
          onPress={() => {
            resolved.retry?.();
          }}
          className="my-1 flex-row items-center gap-2 rounded-md bg-neutral-100 px-3 py-2 active:opacity-80 dark:bg-neutral-900"
          accessibilityRole="button"
          accessibilityLabel={t('agentChat.filePart.imageUnavailableRetry')}
        >
          <AlertCircle size={14} color={colors.mutedForeground} />
          <Text className="text-xs text-muted-foreground">{t('common.imageUnavailable')}</Text>
        </Pressable>
      );
    }
    return (
      <View className="my-1 flex-row items-center gap-2 rounded-md bg-neutral-100 px-3 py-2 dark:bg-neutral-900">
        <AlertCircle size={14} color={colors.mutedForeground} />
        <Text className="text-xs text-muted-foreground">{t('common.imageUnavailable')}</Text>
      </View>
    );
  }

  if (kind === 'video') {
    if (url) {
      return (
        <FilePartVideo
          part={part}
          url={url}
          onLongPress={onLongPress}
          onShare={() => {
            void handleShare();
          }}
          sharing={sharing}
          shareError={shareError}
        />
      );
    }
    if (resolved.status === 'resolving') {
      return (
        <View
          className="my-1 flex-row items-center gap-2 rounded-md bg-neutral-100 px-3 py-2 dark:bg-neutral-900"
          accessibilityLabel={t('common.loading')}
        >
          <ActivityIndicator size="small" />
          <Text className="text-xs text-muted-foreground">{t('common.loading')}</Text>
        </View>
      );
    }
    if (resolved.status === 'error') {
      return (
        <Pressable
          onLongPress={onLongPress}
          onPress={() => {
            resolved.retry?.();
          }}
          className={cn(
            STATE_ACTION_CLASS,
            'my-1 flex-row items-center gap-2 rounded-md bg-neutral-100 px-3 py-2 active:opacity-80 dark:bg-neutral-900'
          )}
          accessibilityRole="button"
          accessibilityLabel={t('agentChat.filePart.retryLoadingFile')}
        >
          <AlertCircle size={14} color={colors.mutedForeground} />
          <Text className="text-xs text-muted-foreground">
            {t('agentChat.filePart.couldNotLoadFile')}
          </Text>
        </Pressable>
      );
    }
    return (
      <View className="my-1 flex-row items-center gap-2 rounded-md bg-neutral-100 px-3 py-2 dark:bg-neutral-900">
        <AlertCircle size={14} color={colors.mutedForeground} />
        <Text className="text-xs text-muted-foreground">
          {t('agentChat.filePart.fileUnavailableInSession')}
        </Text>
      </View>
    );
  }

  return (
    <>
      <Pressable
        onLongPress={onLongPress}
        onPress={handleChipTap}
        disabled={sharing || previewing}
        accessibilityState={{ busy: sharing || previewing || resolved.status === 'resolving' }}
        accessibilityRole="button"
        accessibilityLabel={getFilePartAccessibilityLabel(kind, part.filename)}
        className="my-1 flex-row items-center gap-2 rounded-lg bg-neutral-100 px-3 py-2 active:opacity-80 dark:bg-neutral-900"
      >
        {sharing || previewing || resolved.status === 'resolving' ? (
          <ActivityIndicator size={14} color={colors.mutedForeground} />
        ) : (
          <FileIcon size={14} color={colors.mutedForeground} />
        )}
        <Text className="text-sm text-muted-foreground" numberOfLines={1}>
          {/* i18n-dup-ok: prReview.overview.file_* is a numeral count unit ('1 file'),
              which languages inflect by number; this key is the standalone noun label. */}
          {part.filename ?? t('common.file')}
        </Text>
      </Pressable>
      {preview && url ? (
        <FilePreviewModal
          mode={preview}
          url={url}
          part={part}
          untrusted={untrusted}
          onRetry={
            !untrusted && resolved.attachmentRef
              ? async () => {
                  const epoch = currentAuthEpoch();
                  const ok = await refreshFilePartUrl(part.id);
                  return ok && isCurrentAuthFence(epoch);
                }
              : undefined
          }
          onShare={() => {
            void handleShare();
          }}
          sharing={sharing}
          shareError={shareError}
          onClose={closePreview}
        />
      ) : null}
    </>
  );
}

type FilePartVideoProps = {
  part: FilePart;
  url: string;
  onLongPress?: () => void;
  onShare: () => void;
  sharing: boolean;
  shareError: string | null;
};

/**
 * Inline video surface. Native controls own play, scrub and fullscreen, so the
 * viewer has no separate screen: the part plays in the transcript like an
 * image. The share control reuses the file part's share path, and a share
 * failure renders inline below the frame because the toast layer sits behind a
 * presented sheet.
 */
function FilePartVideo({
  part,
  url,
  onLongPress,
  onShare,
  sharing,
  shareError,
}: Readonly<FilePartVideoProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const player = useVideoPlayer(url, videoPlayer => {
    videoPlayer.loop = false;
  });

  return (
    <View className="my-1">
      <View className="overflow-hidden rounded-lg bg-neutral-100 dark:bg-neutral-900">
        <VideoView
          player={player}
          nativeControls
          contentFit="contain"
          style={VIDEO_STYLE}
          accessibilityLabel={getFilePartAccessibilityLabel('video', part.filename)}
        />
      </View>
      <View className="mt-1 flex-row items-center gap-2">
        <Text
          onLongPress={onLongPress}
          className="min-w-0 flex-1 text-xs text-muted-foreground"
          numberOfLines={1}
        >
          {/* i18n-dup-ok: prReview.overview.file_* is a numeral count unit ('1 file'),
              which languages inflect by number; this key is the standalone noun label. */}
          {part.filename ?? t('common.file')}
        </Text>
        <Pressable
          onPress={onShare}
          disabled={sharing}
          accessibilityRole="button"
          accessibilityState={{ busy: sharing }}
          accessibilityLabel={t('common.share', { title: part.filename ?? t('common.file') })}
          className={cn(ICON_TARGET_BOX_CLASS, 'rounded-md active:opacity-70')}
        >
          {sharing ? (
            <ActivityIndicator size="small" />
          ) : (
            <Share size={18} color={colors.mutedForeground} />
          )}
        </Pressable>
      </View>
      {shareError !== null ? (
        <AccessibleStatus message={shareError} className="mt-1 text-xs text-destructive" />
      ) : null}
    </View>
  );
}

type FilePreviewModalProps = {
  mode: PreviewMode;
  url: string;
  part: FilePart;
  untrusted?: boolean;
  onRetry?: () => Promise<boolean>;
  onClose: () => void;
  onShare?: () => void;
  sharing?: boolean;
  shareError?: string | null;
};

function FilePreviewModal({
  mode,
  url,
  part,
  untrusted = false,
  onRetry,
  onClose,
  onShare,
  sharing = false,
  shareError = null,
}: Readonly<FilePreviewModalProps>) {
  const { id, mime, filename } = part;
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error' | 'unavailable'>('loading');
  const [text, setText] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const epoch = currentAuthEpoch();
    setStatus('loading');
    async function load() {
      try {
        const resolved = await resolveFileText(url, { id, mime, filename }, untrusted);
        if (cancelled || !isCurrentAuthEpoch(epoch)) {
          return;
        }
        setText(resolved);
        setStatus('ready');
      } catch (error) {
        if (cancelled || !isCurrentAuthEpoch(epoch)) {
          return;
        }
        setStatus(getShareFailureKind(error) === 'file-unavailable' ? 'unavailable' : 'error');
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [url, id, mime, filename, attempt, untrusted]);

  function renderBody() {
    if (status === 'loading') {
      return <ActivityIndicator />;
    }
    if (status === 'unavailable') {
      return <Text className="text-sm text-muted-foreground">{t('common.fileUnavailable')}</Text>;
    }
    if (status === 'error') {
      return (
        <View className="gap-3">
          <Text className="text-sm text-muted-foreground">
            {t('agentChat.filePart.couldNotLoadFile')}
          </Text>
          <Pressable
            onPress={() => {
              if (!onRetry) {
                setAttempt(prev => prev + 1);
                return;
              }
              const epoch = currentAuthEpoch();
              setStatus('loading');
              void (async () => {
                const ok = await onRetry();
                if (!isCurrentAuthEpoch(epoch)) {
                  return;
                }
                if (!ok) {
                  setStatus('error');
                } else {
                  setAttempt(prev => prev + 1);
                }
              })();
            }}
            accessibilityRole="button"
            accessibilityLabel={t('agentChat.filePart.retryLoadingFile')}
            className={cn(
              STATE_ACTION_CLASS,
              'rounded-md border border-border px-4 py-2 active:opacity-70'
            )}
          >
            <Text className="text-center text-sm font-medium text-foreground">
              {t('common.retry')}
            </Text>
          </Pressable>
        </View>
      );
    }
    if (text === '') {
      return (
        <Text className="text-xs text-muted-foreground">{t('agentChat.filePart.fileEmpty')}</Text>
      );
    }
    if (mode === 'markdown') {
      return <ChatMarkdownText value={text} />;
    }
    return <Text className="text-sm text-foreground">{text}</Text>;
  }

  return (
    <SessionPageSheet visible onClose={onClose} dismissible>
      <SheetHeader
        // i18n-dup-ok: prReview.overview.file_* is a numeral count unit ('1 file'),
        // which languages inflect by number; this key is the standalone noun label.
        title={part.filename ?? t('common.file')}
        titleEllipsis="middle"
        onDone={onClose}
        doneLabel={t('common.done')}
        onShare={onShare}
        sharing={sharing}
        topInset="ios-page-sheet"
      />
      <AccessibleStatus message={shareError} className="px-4 pt-2 text-sm" />
      {status === 'error' || status === 'unavailable' || (status === 'ready' && text === '') ? (
        <CenteredState contentContainerClassName="px-4">
          <View className="items-center py-6">{renderBody()}</View>
        </CenteredState>
      ) : (
        <ScrollView className="flex-1" contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}>
          {renderBody()}
        </ScrollView>
      )}
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
