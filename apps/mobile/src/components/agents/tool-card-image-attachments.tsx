import { type FilePart, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { AlertCircle, ImageOff } from '@/components/ui/icons';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { ImageViewer } from '@/components/ui/image-viewer';
import { Image } from '@/components/ui/image';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import {
  getToolAttachmentCacheKey,
  getToolImageAttachments,
  IMAGE_PREVIEW_FALLBACK_ASPECT_RATIO,
  resolveImagePreviewAspectRatio,
} from './tool-card-attachments';
import { isToolCardImagePending, useToolCardImageUri } from './tool-card-image-cache';
import { getFilename } from './tool-card-utils';
import { toolInputFields } from './tool-input-fields';
import { useIsUntrustedTranscript } from './untrusted-transcript-context';

function UnavailableRow({
  icon: Icon,
  message,
}: Readonly<{
  icon: typeof ImageOff;
  message: string;
}>) {
  const colors = useThemeColors();
  return (
    <View className="flex-row items-center gap-2 rounded-md bg-neutral-100 px-3 py-2 dark:bg-neutral-900">
      <Icon size={14} color={colors.mutedForeground} />
      <Text className="text-xs text-muted-foreground">{message}</Text>
    </View>
  );
}

type ToolCardImageAttachmentsProps = {
  part: ToolPart;
  imageFailed?: boolean;
  onImageError?: (uri: string) => void;
};

function ToolCardImageAttachment({
  part,
  attachment,
  label,
  imageFailed,
  onImageError,
}: Readonly<ToolCardImageAttachmentsProps & { attachment: FilePart; label: string }>) {
  const { t } = useTranslation();
  const untrusted = useIsUntrustedTranscript();
  const uri = useToolCardImageUri(part.id, attachment, !untrusted);
  const pending = !untrusted && isToolCardImagePending(part.id, attachment);
  const [aspectRatio, setAspectRatio] = useState<number | undefined>(undefined);
  const [failedUri, setFailedUri] = useState<string | undefined>(undefined);
  const failed = imageFailed ?? failedUri === uri;
  const [viewerVisible, setViewerVisible] = useState(false);

  if (uri === undefined) {
    if (pending) {
      return (
        <View
          className="w-full overflow-hidden rounded-md bg-neutral-100 dark:bg-neutral-900"
          accessible
          accessibilityState={{ busy: true }}
          accessibilityLabel={t('agentChat.filePart.loadingImage')}
          // eslint-disable-next-line react-native/no-inline-styles -- measured aspect ratio cannot be a Tailwind class
          style={{ aspectRatio: IMAGE_PREVIEW_FALLBACK_ASPECT_RATIO }}
        >
          <Skeleton className="absolute inset-0" />
        </View>
      );
    }
    return (
      <UnavailableRow
        icon={ImageOff}
        message={t('agentChat.filePart.imagePreviewUnavailableInSession')}
      />
    );
  }

  if (failed) {
    return <UnavailableRow icon={AlertCircle} message={t('common.imageUnavailable')} />;
  }

  return (
    <>
      <Pressable
        onPress={() => {
          setViewerVisible(true);
        }}
        className="w-full overflow-hidden rounded-md bg-neutral-100 active:opacity-80 dark:bg-neutral-900"
        accessibilityRole="button"
        accessibilityLabel={t('agentChat.filePart.openFullScreen', { name: label })}
        // eslint-disable-next-line react-native/no-inline-styles -- measured aspect ratio cannot be a Tailwind class
        style={{ aspectRatio: aspectRatio ?? IMAGE_PREVIEW_FALLBACK_ASPECT_RATIO }}
      >
        {aspectRatio === undefined ? <Skeleton className="absolute inset-0" /> : null}
        <Image
          source={{ uri }}
          cachePolicy="memory"
          className="h-full w-full"
          contentFit="contain"
          transition={0}
          onLoad={event => {
            setAspectRatio(resolveImagePreviewAspectRatio(event.source.width, event.source.height));
          }}
          onError={() => {
            setFailedUri(uri);
            onImageError?.(uri);
          }}
        />
      </Pressable>
      {viewerVisible ? (
        <ImageViewer
          visible={viewerVisible}
          uri={uri}
          filename={label}
          onClose={() => {
            setViewerVisible(false);
          }}
        />
      ) : null}
    </>
  );
}

export function ToolCardImageAttachments({
  part,
  imageFailed,
  onImageError,
}: Readonly<ToolCardImageAttachmentsProps>) {
  const attachments = getToolImageAttachments(part);
  if (attachments.length === 0) {
    return null;
  }

  // Render only the first image attachment per card. Each attachment has its
  // own cache entry, and this card looks up the specific attachment it shows.
  const first = attachments[0];
  if (!first) {
    return null;
  }
  const attachmentFilename = first.filename;
  const filePath = toolInputFields(part).filePath ?? '';
  const label = attachmentFilename ?? getFilename(filePath === '' ? part.tool : filePath);

  return (
    <View className="gap-2">
      <ToolCardImageAttachment
        key={getToolAttachmentCacheKey(part.id, first)}
        part={part}
        attachment={first}
        label={label}
        imageFailed={imageFailed}
        onImageError={onImageError}
      />
    </View>
  );
}
