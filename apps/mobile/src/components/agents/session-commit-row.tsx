import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { GitCommit } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

import { commitPushHintKey, commitSubject, shortCommitHash } from './session-commit-format';

type SessionCommitRowProps = {
  commit: SessionCommit;
  onPress: () => void;
};

/** Compact transcript row for one anchored session commit. */
export function SessionCommitRow({ commit, onPress }: Readonly<SessionCommitRowProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const shortHash = shortCommitHash(commit.commitHash);
  const subject = commitSubject(commit.commitMessage);
  const hintKey = commitPushHintKey(commit);
  const failedPush = commit.pushStatus === 'failed';

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={t('agentChat.commit.openDetailsLabel', { hash: shortHash })}
      className={cn(
        ROW_TARGET_CLASS,
        'w-full flex-row items-center gap-3 rounded-md active:opacity-70'
      )}
      testID="session-commit-row"
    >
      <View className="shrink-0">
        <GitCommit size={16} color={colors.mutedForeground} />
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text
          className="text-sm font-medium text-foreground"
          numberOfLines={1}
          ellipsizeMode="tail"
        >
          {subject || t('agentChat.commit.emptyCommitSubject')}
        </Text>
        <View className="flex-row items-center gap-2">
          <Text variant="mono" numberOfLines={1} className="shrink-0 text-xs text-muted-foreground">
            {shortHash}
          </Text>
          {commit.repository === undefined ? null : (
            <Text
              variant="caption"
              numberOfLines={1}
              ellipsizeMode="tail"
              className="min-w-0 flex-1"
            >
              {commit.repository}
            </Text>
          )}
        </View>
        {hintKey === undefined ? null : (
          <Text
            variant="caption"
            className={cn('font-medium', failedPush ? 'text-destructive' : 'text-muted-foreground')}
          >
            {t(hintKey)}
          </Text>
        )}
      </View>
    </Pressable>
  );
}
