import { type TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AlertTriangle } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { type SkippedGitLabRepository } from '@/lib/code-reviewer-config';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { ltrValueTextStyle } from '@/lib/rtl-text';

/**
 * The server's fixed per-project failure sentences from GitLab enrolment,
 * mapped onto catalog copy so each reason is localized instead of echoing the
 * English server text. Unrecognized reasons stay verbatim as server output.
 */
const SKIPPED_REPOSITORY_REASON_KEYS = {
  'Missing Maintainer role or higher on this GitLab project.':
    'codeReviewer.skippedRepositories.reason.missingMaintainerRole',
  'Project Access Tokens are not allowed by this project or group settings.':
    'codeReviewer.skippedRepositories.reason.accessTokensNotAllowed',
  'Project was not found or Project Access Tokens are disabled for this project.':
    'codeReviewer.skippedRepositories.reason.projectNotFound',
  'GitLab rejected Project Access Token creation for this project (HTTP 400).':
    'codeReviewer.skippedRepositories.reason.tokenCreationRejected',
} as const;

const SERVER_ERROR_REASON =
  /^GitLab returned a server error \(HTTP (\d+)\) while setting up this project\.$/;

function localizedSkippedRepositoryReason(t: TFunction, reason: string): string {
  if (Object.hasOwn(SKIPPED_REPOSITORY_REASON_KEYS, reason)) {
    return t(SKIPPED_REPOSITORY_REASON_KEYS[reason as keyof typeof SKIPPED_REPOSITORY_REASON_KEYS]);
  }
  const serverError = SERVER_ERROR_REASON.exec(reason);
  if (serverError) {
    return t('codeReviewer.skippedRepositories.reason.serverError', { status: serverError[1] });
  }
  return reason;
}

/**
 * Explains which GitLab repositories were turned off while enabling Code
 * Reviewer with partial enrollment, why each one failed, and whether its
 * managed webhook still needs cleanup.
 */
export function GitLabSkippedRepositoriesNotice({
  skippedRepositories,
}: {
  skippedRepositories: readonly SkippedGitLabRepository[];
}) {
  const { t } = useTranslation();
  const colors = useThemeColors();

  if (skippedRepositories.length === 0) {
    return null;
  }

  return (
    <View
      accessible
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      className="gap-2 rounded-xl border border-warn-tile-border bg-warn-tile-bg p-4"
    >
      <View className="flex-row items-start gap-2">
        <AlertTriangle size={16} color={colors.warn} />
        <Text className="flex-1 text-sm font-medium text-warn">
          {t('codeReviewer.skippedRepositories.title', { count: skippedRepositories.length })}
        </Text>
      </View>
      <Text className="text-sm">
        {t('codeReviewer.skippedRepositories.description', { count: skippedRepositories.length })}
      </Text>
      <View className="gap-1.5 ps-2">
        {skippedRepositories.map(repository => (
          <View key={repository.projectId} className="gap-1">
            <Text variant="mono" style={ltrValueTextStyle()}>
              {repository.repoFullName}
            </Text>
            <Text variant="muted" className="text-xs" direction="auto">
              {localizedSkippedRepositoryReason(t, repository.reason)}
            </Text>
            {repository.webhookCleanupFailed ? (
              <Text className="text-xs font-medium text-warn">
                {t('codeReviewer.skippedRepositories.webhookCleanupFailed')}
              </Text>
            ) : null}
          </View>
        ))}
      </View>
      <Text variant="muted" className="text-xs">
        {t('codeReviewer.skippedRepositories.recovery', { count: skippedRepositories.length })}
      </Text>
    </View>
  );
}
