import { FlashList } from '@shopify/flash-list';
import { type TFunction } from 'i18next';
import { type ReactNode, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ImportPreviewRow } from '@/components/ssh/import-preview-row';
import { Button } from '@/components/ui/button';
import { Eyebrow } from '@/components/ui/eyebrow';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { useDetailScreenBottomPadding, useSideInsetStyle } from '@/lib/screen-insets';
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

function keyExtractor(draft: SshConfigHostDraft): string {
  return draft.alias;
}

type SshConfigImportPreviewProps = Readonly<{
  plan: SshConfigPlan;
  /** The aliases the person unchecked. */
  unchecked: ReadonlySet<string>;
  onToggle: (alias: string) => void;
  importing: boolean;
  canImport: boolean;
  onImport: () => void;
  /** The form above the rows, rendered as the list header when rows exist. */
  header?: ReactNode;
}>;

/** What the config describes, one row per host, with the import itself last. */
export function SshConfigImportPreview({
  plan,
  unchecked,
  onToggle,
  importing,
  canImport,
  onImport,
  header,
}: SshConfigImportPreviewProps) {
  const { t } = useTranslation();
  const bottomClearance = useDetailScreenBottomPadding();
  const sideInsetStyle = useSideInsetStyle();
  const renderItem = useCallback(
    ({ item }: { item: SshConfigHostDraft }) => (
      <View className="px-4 pb-2">
        <ImportPreviewRow draft={item} checked={!unchecked.has(item.alias)} onToggle={onToggle} />
      </View>
    ),
    [onToggle, unchecked]
  );

  const footer = (
    <>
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
    </>
  );

  if (plan.hosts.length === 0) {
    return (
      <View className="gap-4">
        <View className="gap-2">
          <Text className="text-sm text-muted-foreground">
            {t('ssh.import.nothingDescription')}
          </Text>
        </View>
        {footer}
      </View>
    );
  }

  return (
    <View className="flex-1" style={sideInsetStyle}>
      <FlashList
        data={plan.hosts}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        contentContainerStyle={{ paddingBottom: bottomClearance }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={
          header === undefined ? null : <View className="gap-5 px-4 pb-5 pt-4">{header}</View>
        }
        ListFooterComponent={<View className="gap-4 px-4 pb-2">{footer}</View>}
      />
    </View>
  );
}
