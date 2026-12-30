import { FlashList } from '@shopify/flash-list';
import { type TFunction } from 'i18next';
import { type ReactElement, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ImportPreviewRow } from '@/components/ssh/import-preview-row';
import { Button } from '@/components/ui/button';
import { Eyebrow } from '@/components/ui/eyebrow';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { useDetailScreenBottomPadding, useSideInsetMarginStyle } from '@/lib/screen-insets';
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

const EMPTY_HOSTS: readonly SshConfigHostDraft[] = [];
const LIST_STYLE = { flex: 1 };

type SshConfigImportPreviewProps = Readonly<{
  /** The plan to preview, or null while no current plan is shown. */
  plan: SshConfigPlan | null;
  /** The form above the rows, kept mounted while the person types. */
  header?: ReactElement | null;
  /** The aliases the person unchecked. */
  unchecked: ReadonlySet<string>;
  onToggle: (alias: string) => void;
  importing: boolean;
  canImport: boolean;
  onImport: () => void;
}>;

/** What the config describes, one row per host, with the import itself last. */
export function SshConfigImportPreview({
  plan,
  header,
  unchecked,
  onToggle,
  importing,
  canImport,
  onImport,
}: SshConfigImportPreviewProps) {
  const { t } = useTranslation();
  const paddingBottom = useDetailScreenBottomPadding();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const hosts = plan?.hosts ?? EMPTY_HOSTS;
  const contentContainerStyle = useMemo(
    () => ({
      paddingBottom,
      paddingHorizontal: 16,
      paddingTop: 16,
    }),
    [paddingBottom]
  );

  const renderItem = useCallback(
    ({ item }: { item: SshConfigHostDraft | undefined }) => {
      if (item === undefined) {
        return null;
      }
      return (
        <View className="pb-2">
          <ImportPreviewRow draft={item} checked={!unchecked.has(item.alias)} onToggle={onToggle} />
        </View>
      );
    },
    [onToggle, unchecked]
  );

  const listEmpty =
    plan !== null && hosts.length === 0 ? (
      <Text className="text-sm text-muted-foreground">{t('ssh.import.nothingDescription')}</Text>
    ) : null;

  const footer =
    plan === null ? null : (
      <View className="gap-4">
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
      </View>
    );

  return (
    <FlashList<SshConfigHostDraft>
      style={[LIST_STYLE, sideInsetMarginStyle]}
      contentContainerStyle={contentContainerStyle}
      data={hosts}
      extraData={unchecked}
      keyExtractor={(item: SshConfigHostDraft | undefined, index) => item?.alias ?? String(index)}
      renderItem={renderItem}
      ListHeaderComponent={header}
      ListEmptyComponent={listEmpty}
      ListFooterComponent={footer}
      maintainVisibleContentPosition={{ disabled: true }}
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
    />
  );
}
