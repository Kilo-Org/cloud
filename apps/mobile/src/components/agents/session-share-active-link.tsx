import { type SessionShareDuration } from '@kilocode/session-ingest-contracts';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { useStatusAnnouncement } from '@/lib/a11y/status-announcement';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';

/** The inline outcome of the copy action on a live share link. */
export type ShareCopyState = 'idle' | 'copied' | 'failed';

/** The one press-time action a link's sheet can be running. */
export type ShareDistribution = 'copy' | 'share';

export const DURATION_LABEL_KEYS = {
  '1h': 'sessionShare.duration1h',
  '1d': 'sessionShare.duration1d',
  '7d': 'sessionShare.duration7d',
  '30d': 'sessionShare.duration30d',
  forever: 'sessionShare.durationForever',
} as const satisfies Record<SessionShareDuration, string>;

/**
 * A live share link: its lifetime and message scope, the URL itself, and the
 * actions that use it. The URL is shown as a pressable copy target and every
 * action repeats the copy outcome inline, because a toast would render behind
 * the sheet's window.
 */
export function ShareActiveLink({
  url,
  lifetime,
  includeNewMessages,
  copyState,
  busy,
  revoking,
  distribution,
  onCopy,
  onShare,
  onRevoke,
}: Readonly<{
  url: string;
  /** The chosen lifetime; `forever` is the one that never expires. */
  lifetime: SessionShareDuration;
  includeNewMessages: boolean;
  copyState: ShareCopyState;
  busy: boolean;
  /** The revoke mutation itself, which is the only one this panel can run. */
  revoking: boolean;
  /** The press-time read or native hand-off currently running, if any. */
  distribution: ShareDistribution | null;
  onCopy: () => void;
  onShare: () => void;
  onRevoke: () => void;
}>) {
  const { t } = useTranslation();
  let statusMessage: string | null = null;
  if (copyState === 'failed') {
    statusMessage = t('agentChat.chatLink.couldNotCopyLink');
  } else if (copyState === 'copied') {
    statusMessage = t('agentChat.chatLink.linkCopied');
  }
  useStatusAnnouncement(statusMessage);
  const lifetimeLabel =
    lifetime === 'forever'
      ? t('sessionShare.neverExpires')
      : t('sessionShare.expiresIn', { duration: t(DURATION_LABEL_KEYS[lifetime]) });
  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text variant="caption">{lifetimeLabel}</Text>
        <Text variant="caption">
          {includeNewMessages
            ? t('sessionShare.includesNewMessages')
            : t('sessionShare.excludesNewMessages')}
        </Text>
      </View>
      <Pressable
        onPress={onCopy}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel={t('common.copyLink')}
        accessibilityState={{ disabled: busy }}
        className={`${ROW_TARGET_CLASS} active:opacity-70`}
        testID="session-share-url"
      >
        <Card>
          <Text variant="mono" className="text-xs text-foreground">
            {url}
          </Text>
        </Card>
      </Pressable>
      {statusMessage !== null ? (
        <Text
          variant="caption"
          className={copyState === 'failed' ? 'text-destructive' : 'text-foreground'}
          accessibilityLiveRegion="polite"
          testID="session-share-copy-status"
        >
          {statusMessage}
        </Text>
      ) : null}
      <Button
        variant="outline"
        className="w-full"
        loading={distribution === 'copy'}
        disabled={busy}
        onPress={onCopy}
        testID="session-share-copy"
      >
        {t('common.copyLink')}
      </Button>
      <Button
        variant="outline"
        className="w-full"
        loading={distribution === 'share'}
        disabled={busy}
        onPress={onShare}
        testID="session-share-sheet"
      >
        {t('agentChat.chatLink.shareLink')}
      </Button>
      <Button
        variant="outline-destructive"
        className="w-full"
        loading={revoking}
        disabled={busy}
        onPress={onRevoke}
        testID="session-share-revoke"
      >
        {t('sessionShare.revoke')}
      </Button>
    </View>
  );
}
