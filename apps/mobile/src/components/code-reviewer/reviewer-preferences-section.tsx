import { supportsAutoResolveFixedThreads } from '@kilocode/app-shared/code-review';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Bot, CheckCheck, ScrollText } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import {
  type ConfigPatch,
  PLATFORM_CAPABILITIES,
  type ReviewConfigData,
  type ReviewerPlatform,
} from '@/lib/code-reviewer-config';

type ReviewerPreferencesData = Pick<
  ReviewConfigData,
  'disableReviewMd' | 'skipBotPullRequests' | 'autoResolveFixedThreads'
>;

/** The switch rows shared by the Code Reviewer overview and its dev fixture. */
export function ReviewerPreferencesSection({
  platform,
  data,
  canEdit,
  isSaving,
  onSave,
}: Readonly<{
  platform: ReviewerPlatform;
  data: ReviewerPreferencesData;
  canEdit: boolean;
  isSaving: boolean;
  onSave: (patch: ConfigPatch) => void;
}>) {
  const { t } = useTranslation();
  const capabilities = PLATFORM_CAPABILITIES[platform];
  const disabled = !canEdit || isSaving;

  return (
    <>
      {/* Every platform that reaches this body offers the review-md setting;
          the bot-detection row exists on GitHub only, whose webhooks carry the
          user type GitLab's do not. */}
      <View className="gap-3">
        <RowGroup leadingTile>
          <PreferenceRow
            icon={ScrollText}
            title={t('codeReviewer.followReviewMd')}
            subtitle={t('codeReviewer.followReviewMdSubtitle')}
            value={!data.disableReviewMd}
            disabled={disabled}
            onValueChange={value => {
              onSave({ disableReviewMd: !value });
            }}
          />
          {capabilities.skipBotPullRequests && (
            <PreferenceRow
              icon={Bot}
              title={t('codeReviewer.skipBotPullRequests.title')}
              value={data.skipBotPullRequests}
              disabled={disabled}
              onValueChange={value => {
                onSave({ skipBotPullRequests: value });
              }}
            />
          )}
        </RowGroup>
        {/* The explanation is the caption the card answers to, so the bot row
            keeps its two-line subtitle budget whatever the width, as Voice
            input does in Preferences. */}
        {capabilities.skipBotPullRequests && (
          <Text variant="caption">{t('codeReviewer.skipBotPullRequests.subtitle')}</Text>
        )}
      </View>

      {supportsAutoResolveFixedThreads(platform) && (
        <View className="gap-3">
          <RowGroup leadingTile>
            <PreferenceRow
              icon={CheckCheck}
              title={t('codeReviewer.autoResolveFixedThreads.title')}
              value={data.autoResolveFixedThreads}
              disabled={disabled}
              onValueChange={value => {
                onSave({ autoResolveFixedThreads: value });
              }}
            />
          </RowGroup>
          <Text variant="caption">
            {t(
              platform === 'gitlab'
                ? 'codeReviewer.autoResolveFixedThreads.gitlabSubtitle'
                : 'codeReviewer.autoResolveFixedThreads.githubSubtitle'
            )}
          </Text>
        </View>
      )}
    </>
  );
}
