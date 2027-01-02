import { FlashList } from '@shopify/flash-list';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { ImageViewer } from '@/components/ui/image-viewer';
import { SheetHeader } from '@/components/sheet-header';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { PREVIEW_TOO_LARGE, transferErrorMessage } from '@/lib/ssh/files/error-copy';
import { chunkPreviewText } from '@/lib/ssh/files/preview-chunks';

const listStyle = { flex: 1 } satisfies ViewStyle;
const listContentStyle = { paddingBottom: 16 } satisfies ViewStyle;

/**
 * Chunks keep their trailing line ending so they concatenate back to the file
 * text, but each chunk is its own text block: the boundary line ending would
 * lay out an extra blank line before the next cell, so drop it at render time.
 * Strip the whole CRLF pair; leaving the `\r` still renders a line break.
 */
function renderChunkText(chunk: string): string {
  return chunk.replace(/\r?\n$/, '');
}

export type FilePreview = Readonly<{
  name: string;
  kind: 'text' | 'image';
  loading: boolean;
  text: string | null;
  uri: string | null;
  /** The core's failure category when the file could not be fetched. */
  code: string | null;
}>;

type FilePreviewSheetProps = Readonly<{
  preview: FilePreview | null;
  onClose: () => void;
  onShare: () => void;
  onRetry: () => void;
}>;

/**
 * A remote file read in place: text under a bounded sheet, an image through the
 * app's zooming viewer. Anything larger than the preview limit is shared
 * instead, which is why this surface never streams.
 */
export function FilePreviewSheet({ preview, onClose, onShare, onRetry }: FilePreviewSheetProps) {
  const { t } = useTranslation();
  const text = preview?.text ?? null;
  const chunks = useMemo(() => (text === null ? [] : chunkPreviewText(text)), [text]);

  if (preview === null) {
    return null;
  }

  const canShare = preview.code === null || preview.code === PREVIEW_TOO_LARGE;
  const share = canShare ? onShare : undefined;

  if (preview.kind === 'image' && preview.uri !== null) {
    return (
      <ImageViewer
        visible
        uri={preview.uri}
        filename={preview.name}
        onShare={share}
        onClose={onClose}
      />
    );
  }

  return (
    <Sheet visible snapPoints={['75%']} onClose={onClose}>
      <SheetHeader
        title={preview.name}
        titleEllipsis="middle"
        onDone={onClose}
        onShare={share}
        sharing={preview.loading}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <View className="flex-1 gap-2 px-4 pb-2">
        {preview.loading ? (
          <View className="flex-1 items-center justify-center gap-3">
            <ActivityIndicator />
            <Text className="text-sm text-muted-foreground">{t('ssh.files.previewLoading')}</Text>
          </View>
        ) : null}
        {!preview.loading && preview.code !== null ? (
          <View className="flex-1 items-center justify-center gap-3">
            <AccessibleStatus message={transferErrorMessage(t, preview.code)} className="text-sm" />
            {/* The file stays past the limit, so the header's Share is the way on. */}
            {preview.code === PREVIEW_TOO_LARGE ? null : (
              <Button variant="outline" className={STATE_ACTION_CLASS} onPress={onRetry}>
                <Text>{t('common.retry')}</Text>
              </Button>
            )}
          </View>
        ) : null}
        {!preview.loading && preview.code === null ? (
          <FlashList
            style={listStyle}
            contentContainerStyle={listContentStyle}
            data={chunks}
            keyExtractor={(_, index) => String(index)}
            renderItem={({ item }) => (
              <Text selectable className="font-mono text-xs leading-[1rem] text-foreground">
                {renderChunkText(item)}
              </Text>
            )}
          />
        ) : null}
      </View>
    </Sheet>
  );
}
