import { type ReactNode } from 'react';
import { View } from 'react-native';
import { type TFunction } from 'i18next';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';

type RenderProfileRowArgs = {
  isProfileLoading: boolean;
  t: TFunction;
  isProfileError: boolean;
  onRetryProfile: () => void;
};

/**
 * Keep the environment visible while it gates Start, without showing a default
 * before the query settles. Every state renders the same card; the loading and
 * failure states are one title line, and a failure adds the retry action.
 *
 * `NewSessionProfileRow` reuses this body for its loading and failure states so
 * both rows share one card shape.
 *
 * This module stays free of the app's icon barrel: the mounted suite that
 * renders it cannot load `lucide-react-native`, so the tappable
 * `NewSessionProfileRow` (which needs the chevron) lives with its screen.
 */
export function renderProfileRowBody({
  t,
  isProfileLoading,
  isProfileError,
  onRetryProfile,
}: Readonly<RenderProfileRowArgs>): ReactNode {
  let title = t('agentChat.newSession.defaultEnvironment');
  const showError = isProfileError && !isProfileLoading;
  if (isProfileLoading) {
    title = t('common.loading');
  } else if (showError) {
    title = t('agentChat.newSession.couldNotLoadEnvironment');
  }

  return (
    <View className="flex-row items-center gap-2">
      <View className="min-w-0 flex-1 gap-1">
        <Text
          className={cn(
            'text-sm leading-[1.25rem] text-foreground',
            isProfileLoading && 'text-muted-foreground',
            showError && 'text-destructive'
          )}
          numberOfLines={1}
          accessibilityLiveRegion="polite"
          accessibilityState={{ busy: isProfileLoading }}
        >
          {title}
        </Text>
      </View>
      {showError ? (
        <Button
          variant="link"
          size="sm"
          className={STATE_ACTION_CLASS}
          onPress={onRetryProfile}
          accessibilityLabel={t('agentChat.newSession.retryLoadingEnvironment')}
        >
          <Text>{t('common.retry')}</Text>
        </Button>
      ) : null}
    </View>
  );
}
