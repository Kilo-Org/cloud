import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { TriangleAlert } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { bitbucketConnectHref } from '@/lib/bitbucket-connect-navigation';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';

/**
 * A connected Bitbucket workspace access token can carry provider scopes Kilo
 * did not request. The card names them, explains the workspace-wide access the
 * token grants, and sends a manager to the existing token replacement sheet;
 * a reader who cannot manage the connection gets guidance instead of a button.
 */
export function BitbucketAdditionalPermissionsWarning({
  scopes,
  canManage,
  scope,
}: Readonly<{
  scopes: readonly string[];
  canManage: boolean;
  scope: string;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const pushOnce = useSinglePushRoute();

  if (scopes.length === 0) {
    return null;
  }

  return (
    <View className="gap-3 rounded-xl border border-warn-tile-border bg-warn-tile-bg p-4">
      <View accessible accessibilityRole="alert" accessibilityLiveRegion="polite" className="gap-1">
        <View className="flex-row items-center gap-2">
          <TriangleAlert size={16} color={colors.warn} />
          <Text className="flex-1 text-base font-medium text-warn">
            {t('codeReviewer.bitbucket.unexpectedScopesTitle')}
          </Text>
        </View>
        <Text className="text-foreground">{t('codeReviewer.bitbucket.unexpectedScopesIntro')}</Text>
        <Text variant="mono" className="text-foreground">
          {scopes.join(', ')}
        </Text>
        <Text className="text-foreground">
          {t('codeReviewer.bitbucket.unexpectedScopesConsequence')}
        </Text>
        {canManage ? null : (
          <Text className="text-foreground">
            {t('codeReviewer.bitbucket.unexpectedScopesReadOnly')}
          </Text>
        )}
      </View>
      {canManage ? (
        <Button
          size="sm"
          variant="outline"
          className="self-start"
          onPress={() => {
            pushOnce(bitbucketConnectHref(scope));
          }}
        >
          <Text>{t('codeReviewer.bitbucket.replaceToken')}</Text>
        </Button>
      ) : null}
    </View>
  );
}
