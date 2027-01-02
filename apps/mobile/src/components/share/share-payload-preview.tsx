import { File as FileIcon } from '@/components/ui/icons';
import { ScrollView, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Image } from '@/components/ui/image';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { formatFileSize, formatNumber } from '@/lib/format';
import { AGENT_ATTACHMENT_MAX_FILES } from '@/lib/agent-attachments/constants';
import { describeClassificationFailure } from '@/lib/agent-attachments/validate';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { type SharePayload, sharePreviewText } from '@/lib/share-payload';

import {
  type AcceptedShareFile,
  type RejectedNote,
  type SharePayloadValidation,
} from './share-payload-validation';

type SharePayloadPreviewProps = {
  payload: SharePayload;
  validation: SharePayloadValidation | null;
};

function PreviewImages({ files }: { files: readonly AcceptedShareFile[] }) {
  const images = files.filter(f => f.kind === 'image').slice(0, 5);
  if (images.length === 0) {
    return null;
  }
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      className="max-h-16"
      contentContainerClassName="flex-row gap-2"
    >
      {images.map(file => (
        <Image
          key={file.uri}
          source={{ uri: file.uri }}
          className="h-16 w-16 rounded-md bg-muted"
          contentFit="cover"
          transition={0}
          cachePolicy="memory"
          accessibilityLabel={file.name}
        />
      ))}
    </ScrollView>
  );
}

function PreviewDocuments({ files }: { files: readonly AcceptedShareFile[] }) {
  const colors = useThemeColors();
  const documents = files.filter(f => f.kind === 'document');
  if (documents.length === 0) {
    return null;
  }
  return (
    <View className="gap-1.5">
      {documents.map(file => (
        <View key={file.uri} className="flex-row items-center gap-2">
          <FileIcon size={14} color={colors.mutedForeground} />
          <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground">
            {file.name}
          </Text>
          <Text className="text-xs text-muted-foreground">
            {formatFileSize(file.measuredSize, i18n.language)}
          </Text>
        </View>
      ))}
    </View>
  );
}

function RejectionNotes({ notes }: { notes: readonly RejectedNote[] }) {
  if (notes.length === 0) {
    return null;
  }
  return (
    <View className="gap-0.5">
      {notes.map(note => (
        <Text key={`${note.name}-${note.reason}`} className="text-xs text-muted-foreground">
          {note.name}: {describeClassificationFailure(note.reason)}
        </Text>
      ))}
    </View>
  );
}

/**
 * Height-bounded payload preview for the share gate header.
 * Images → horizontal thumbnail row (max 5, ~64pt). Documents → name + size.
 * Text → clamped to 3 lines. Skeleton while async measurement runs.
 */
export function SharePayloadPreview({ payload, validation }: Readonly<SharePayloadPreviewProps>) {
  const { t } = useTranslation();
  if (validation === null) {
    return (
      <View className="gap-2 px-4 pb-2">
        <Skeleton className="h-16 w-full rounded-md" />
      </View>
    );
  }

  if (validation.kind === 'all-rejected') {
    // Only the names belong here: the terminal message already says why the
    // gate cannot continue, and these say which file was unreadable. Other
    // all-rejected outcomes stay a bare message.
    if (validation.failedCopies.length === 0) {
      return null;
    }
    return (
      <View className="gap-0.5 px-4 pb-2">
        {validation.failedCopies.map((name, index) => (
          <Text
            key={`${name}-${index}`}
            numberOfLines={1}
            className="text-xs text-muted-foreground"
          >
            {name}
          </Text>
        ))}
      </View>
    );
  }

  const text = sharePreviewText(payload.text);
  const hasText = text !== '';
  const hasFiles = validation.accepted.length > 0;

  return (
    <View className="gap-2 px-4 pb-2">
      {hasText ? (
        <Text numberOfLines={3} className="text-sm leading-[1.25rem] text-foreground">
          {text}
        </Text>
      ) : null}
      {hasFiles ? (
        <>
          <PreviewImages files={validation.accepted} />
          <PreviewDocuments files={validation.accepted} />
        </>
      ) : null}
      {validation.truncated ? (
        <Text className="text-xs text-muted-foreground">
          {/* i18n-dup-ok: 'share.onlyFirstFilesAttached_other' is this counted message's plural other category — the bare key carries that copy by i18next convention, and every catalog inflects the family by its own count rules. */}
          {t('share.onlyFirstFilesAttached', {
            count: AGENT_ATTACHMENT_MAX_FILES,
            displayCount: formatNumber(AGENT_ATTACHMENT_MAX_FILES, i18n.language),
          })}
        </Text>
      ) : null}
      <RejectionNotes notes={validation.rejectedNotes} />
    </View>
  );
}
