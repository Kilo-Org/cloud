import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { Pressable, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { GitCommit } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

import { parseCommitMessage } from './session-commits';

type CommitRowProps = {
  commit: SessionCommit;
  onPress: (commit: SessionCommit) => void;
};

/**
 * Compact inline transcript row for one anchored commit: icon, optional
 * repository, seven-character hash, and single-line subject. Opening it shows
 * the full commit details sheet.
 */
export function CommitRow({ commit, onPress }: Readonly<CommitRowProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const shortHash = commit.commitHash.slice(0, 7);
  const { subject } = parseCommitMessage(commit.commitMessage);
  const repository = commit.repository;

  return (
    <Pressable
      onPress={() => {
        onPress(commit);
      }}
      accessibilityRole="button"
      accessibilityLabel={t('agentChat.commitDetails.rowAccessibility', { hash: shortHash })}
      className={cn(
        'min-w-0 flex-row items-center gap-2 self-start px-4 active:opacity-70',
        TOUCH_TARGET_CLASS
      )}
      testID={`commit-row-${commit.commitHash}`}
    >
      <View className="shrink-0">
        <GitCommit size={14} color={colors.mutedForeground} />
      </View>
      {repository !== undefined && repository.length > 0 ? (
        <>
          <Text className="min-w-0 shrink text-xs text-muted-foreground" numberOfLines={1}>
            {repository}
          </Text>
          <Text className="shrink-0 text-xs text-muted-foreground">·</Text>
        </>
      ) : null}
      <Text className="shrink-0 font-mono text-xs text-muted-foreground">{shortHash}</Text>
      <Text className="shrink-0 text-xs text-muted-foreground">·</Text>
      <Text className="min-w-0 shrink text-xs text-muted-foreground" numberOfLines={1}>
        {subject.length > 0 ? subject : t('agentChat.commitDetails.emptySubject')}
      </Text>
    </Pressable>
  );
}
