import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { AlertCircle, GitBranch, GitPullRequest, Loader2, X } from '@/components/ui/icons';
import { SpinningIcon } from '@/components/ui/spinning-icon';
import { Text } from '@/components/ui/text';
import { INLINE_LINK_BOX_CLASS } from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

import { type StackedWorkspaceStatus } from './new-session-prefill';

type StackedOnChipProps = {
  branch: string;
  prNumber: number | null;
  status: StackedWorkspaceStatus;
  onRemove: () => void;
};

function StackedStatusIcon({
  status,
  prNumber,
}: Readonly<{ status: StackedWorkspaceStatus; prNumber: number | null }>) {
  const colors = useThemeColors();
  if (status === 'loading') {
    return <SpinningIcon icon={Loader2} size={14} color={colors.mutedForeground} />;
  }
  if (status === 'ready') {
    return prNumber !== null ? (
      <GitPullRequest size={14} color={colors.mutedForeground} />
    ) : (
      <GitBranch size={14} color={colors.mutedForeground} />
    );
  }
  const iconColor = status === 'error' ? colors.destructive : colors.warn;
  return <AlertCircle size={14} color={iconColor} />;
}

/** The stack base of a new session: the parent branch, optional PR and removal. */
export function StackedOnChip({
  branch,
  prNumber,
  status,
  onRemove,
}: Readonly<StackedOnChipProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();

  return (
    <View className="flex-row items-center gap-1.5 self-start rounded-full border border-border bg-secondary px-2 py-1">
      <StackedStatusIcon status={status} prNumber={prNumber} />
      <Text className="shrink text-xs font-medium text-foreground" numberOfLines={1}>
        {t('agentChat.newSession.stackedOn')}
      </Text>
      {prNumber !== null ? (
        <Text className="shrink text-xs font-medium text-foreground">#{prNumber}</Text>
      ) : null}
      <Text className="shrink text-xs font-medium text-foreground" numberOfLines={1}>
        {branch}
      </Text>
      <Pressable
        onPress={onRemove}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={t('agentChat.newSession.removeStackedWorkspace')}
        className={cn(INLINE_LINK_BOX_CLASS, 'px-1 active:opacity-70')}
      >
        <X size={14} color={colors.mutedForeground} />
      </Pressable>
    </View>
  );
}
