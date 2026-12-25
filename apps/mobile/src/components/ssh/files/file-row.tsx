import { type SftpEntry } from '../../../../modules/kilo-ssh/src';
import { type TFunction } from 'i18next';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { Card } from '@/components/ui/card';
import { IconTile } from '@/components/ui/icon-tile';
import { FileIcon, FolderOpen, ImageIcon } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import { Text } from '@/components/ui/text';
import { NEUTRAL_TINT } from '@/lib/agent-color';
import { formatDate, formatFileSize } from '@/lib/format';
import { type PreviewKind, previewKindOf } from '@/lib/ssh/files/paths';

type FileRowProps = Readonly<{
  entry: SftpEntry;
  onPress: (entry: SftpEntry) => void;
  onLongPress: (entry: SftpEntry) => void;
}>;

/** One directory entry: what it is, its size and when it changed. */
export const FileRow = memo(function FileRow({ entry, onPress, onLongPress }: FileRowProps) {
  const { t, i18n } = useTranslation();
  const directory = entry.kind === 'directory';
  const preview = previewKindOf(entry);
  const Icon = iconOf(directory, preview);
  const details =
    entry.modifiedUnix === null ? [] : [modifiedLabel(entry.modifiedUnix, i18n.language)];
  if (!directory && entry.kind !== 'other') {
    details.unshift(formatFileSize(entry.size, i18n.language));
  }
  const meaning = meaningOf(t, directory, preview);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[entry.name, meaning, ...details].join(', ')}
      accessibilityHint={directory ? t('ssh.files.openFolderHint') : t('ssh.files.openFileHint')}
      className="active:opacity-70"
      onPress={() => {
        onPress(entry);
      }}
      onLongPress={() => {
        onLongPress(entry);
      }}
    >
      <Card padding="none">
        <View className="flex-row items-center gap-3 px-3 py-2.5">
          <IconTile icon={Icon} tint={NEUTRAL_TINT} />
          <View className="min-w-0 flex-1">
            <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
              {entry.name}
            </Text>
            <Text className="text-xs text-muted-foreground" numberOfLines={1}>
              {details.length === 0 ? meaning : details.join(' · ')}
            </Text>
          </View>
          {directory ? <RowChevron /> : null}
        </View>
      </Card>
    </Pressable>
  );
});

function iconOf(directory: boolean, preview: PreviewKind | null) {
  if (directory) {
    return FolderOpen;
  }
  return preview === 'image' ? ImageIcon : FileIcon;
}

function meaningOf(t: TFunction, directory: boolean, preview: PreviewKind | null): string {
  if (directory) {
    return t('ssh.files.kindFolder');
  }
  if (preview === 'image') {
    return t('common.image');
  }
  return t('common.file');
}

function modifiedLabel(unixSeconds: number, language: string): string {
  return formatDate(new Date(unixSeconds * 1000), language, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
