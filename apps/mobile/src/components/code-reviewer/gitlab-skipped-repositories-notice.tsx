import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AlertCircle } from '@/components/ui/icons';
import { SelectableText } from '@/components/ui/selectable-text';
import { Text } from '@/components/ui/text';
import {
  gitLabSkippedRepositoryReasonCopy,
  type SkippedRepository,
} from '@/lib/code-reviewer-config';
import { formatNumber } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { ltrValueTextStyle } from '@/lib/rtl-text';

/**
 * Explains which GitLab repositories the server turned off while partially
 * enabling Code Reviewer. Rendering nothing for an empty list keeps the notice
 * absent unless the cached toggle result actually skipped a project.
 */
export function GitLabSkippedRepositoriesNotice({
  repositories,
}: Readonly<{ repositories: readonly SkippedRepository[] }>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  if (repositories.length === 0) {
    return null;
  }
  const count = repositories.length;
  const displayCount = formatNumber(count, i18n.language);

  return (
    <View className="gap-3 rounded-xl border border-warn-tile-border bg-warn-tile-bg p-4">
      <View className="flex-row items-start gap-2">
        <View className="mt-0.5">
          <AlertCircle size={16} color={colors.warn} />
        </View>
        <View className="flex-1 gap-3">
          <View className="gap-1">
            <Text className="text-sm font-medium">
              {t('codeReviewer.partialEnable.noticeTitle', { count, displayCount })}
            </Text>
            <Text variant="muted" className="text-xs">
              {t('codeReviewer.partialEnable.noticeDescription', { count, displayCount })}
            </Text>
          </View>
          <View className="gap-2">
            {repositories.map(repository => {
              const reasonCopy = gitLabSkippedRepositoryReasonCopy(repository.reason);
              let reasonText = repository.reason;
              if (reasonCopy) {
                reasonText = reasonCopy.options
                  ? t(reasonCopy.key, reasonCopy.options)
                  : t(reasonCopy.key);
              }
              return (
                <View key={repository.projectId} className="gap-1">
                  <SelectableText
                    className="font-mono text-xs font-medium"
                    style={ltrValueTextStyle()}
                  >
                    {repository.repoFullName}
                  </SelectableText>
                  <Text
                    variant="muted"
                    className="text-xs"
                    direction={reasonCopy ? undefined : 'auto'}
                  >
                    {reasonText}
                  </Text>
                  {repository.webhookCleanupFailed ? (
                    <Text variant="muted" className="text-xs">
                      {t('codeReviewer.partialEnable.webhookCleanupFailed')}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
          <Text variant="muted" className="text-xs">
            {t('codeReviewer.partialEnable.recovery', { count })}
          </Text>
        </View>
      </View>
    </View>
  );
}
