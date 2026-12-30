import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Text } from '@/components/ui/text';
import { type SkippedGitLabRepository } from '@/lib/hooks/use-code-reviewer';

/**
 * Warning shown after a partial GitLab enable turned off repositories that
 * could not be set up. Lists why each one was skipped, plus the managed
 * webhook cleanup note when the server could not remove its hook.
 */
export function GitLabSkippedRepositoriesBanner({
  repositories,
}: Readonly<{ repositories: readonly SkippedGitLabRepository[] }>) {
  const { t } = useTranslation();

  if (repositories.length === 0) {
    return null;
  }

  return (
    <View accessibilityRole="alert" className="gap-2 rounded-xl bg-warn-tile-bg p-4">
      <Text className="text-sm font-medium">
        {t('codeReviewer.gitlabPartialEnable.title', { count: repositories.length })}
      </Text>
      <Text variant="muted" className="text-xs">
        {t('codeReviewer.gitlabPartialEnable.description', { count: repositories.length })}
      </Text>
      <View className="gap-2">
        {repositories.map(repository => (
          <View key={repository.projectId} className="gap-1">
            <Text className="text-xs font-medium">{repository.repoFullName}</Text>
            <Text variant="muted" className="text-xs">
              {repository.reason}
            </Text>
            {repository.webhookCleanupFailed ? (
              <Text variant="muted" className="text-xs">
                {t('codeReviewer.gitlabPartialEnable.webhookCleanupFailed')}
              </Text>
            ) : null}
          </View>
        ))}
      </View>
      <Text variant="muted" className="text-xs">
        {t('codeReviewer.gitlabPartialEnable.followUp')}
      </Text>
    </View>
  );
}
