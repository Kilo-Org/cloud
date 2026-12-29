import { type TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import { GitBranch, X } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { ICON_TARGET_BOX_CLASS } from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

import { type StackedWorkspaceState } from './stacked-workspace-state';

type StackedWorkspaceChipProps = {
  state: StackedWorkspaceState;
  onRetry?: () => void;
  onRemove: () => void;
};

type StackedWorkspaceChipCopy = {
  title: string;
  subtitle: string;
};

function titleForState(
  state: Exclude<StackedWorkspaceState, { kind: 'idle' }>,
  t: TFunction
): StackedWorkspaceChipCopy {
  switch (state.kind) {
    case 'loading': {
      const label = state.target.repository || state.target.branch;
      return {
        title: label.length > 0 ? label : t('agentChat.stackedWorkspace.loading'),
        subtitle: t('agentChat.stackedWorkspace.loading'),
      };
    }
    case 'ready': {
      const repository = state.source.repository || state.target.repository;
      return {
        title: repository.length > 0 ? repository : t('agentChat.stackedWorkspace.startNew'),
        subtitle: t('agentChat.stackedWorkspace.stackOn', { branch: state.source.branch }),
      };
    }
    case 'refused': {
      const message = state.message || t('agentChat.stackedWorkspace.refusedFallback');
      return {
        title: state.target.repository || t('agentChat.stackedWorkspace.startNew'),
        subtitle: message,
      };
    }
    case 'ip-allow-list': {
      const message = state.message || t('agentChat.stackedWorkspace.ipAllowListFallback');
      return {
        title: state.target.repository || t('agentChat.stackedWorkspace.startNew'),
        subtitle: message,
      };
    }
    case 'error': {
      return {
        title: state.target.repository || t('agentChat.stackedWorkspace.startNew'),
        subtitle: t('agentChat.stackedWorkspace.errorFallback'),
      };
    }
    default: {
      return {
        title: t('agentChat.stackedWorkspace.startNew'),
        subtitle: t('agentChat.stackedWorkspace.errorFallback'),
      };
    }
  }
}

/** The locked parent workspace chip with loading, ready, refusal, and retry states. */
export function StackedWorkspaceChip({
  state,
  onRetry,
  onRemove,
}: Readonly<StackedWorkspaceChipProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  if (state.kind === 'idle') {
    return null;
  }
  const { title, subtitle } = titleForState(state, t);
  const isError = state.kind === 'error';
  const isWaiting = state.kind === 'loading';

  return (
    <Card padding="none">
      <ConfigureRow
        testID="stacked-workspace-chip"
        icon={GitBranch}
        title={title}
        subtitle={subtitle}
        subtitleNumberOfLines="all"
        variant="action"
        trailingIsTarget
        trailing={
          <View className="flex-row items-center gap-2">
            {isWaiting ? (
              <ActivityIndicator
                accessibilityLabel={t('agentChat.stackedWorkspace.loading')}
                color={colors.mutedForeground}
              />
            ) : null}
            <Pressable
              onPress={onRemove}
              accessibilityRole="button"
              accessibilityLabel={t('agentChat.stackedWorkspace.remove')}
              className={cn(ICON_TARGET_BOX_CLASS, 'active:opacity-70')}
              testID="stacked-workspace-chip-remove"
            >
              <X size={16} color={colors.mutedForeground} />
            </Pressable>
          </View>
        }
      />
      {isError && onRetry ? (
        <View className="px-4 pb-4">
          <Button
            variant="outline"
            size="sm"
            onPress={onRetry}
            accessibilityLabel={t('common.retry')}
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        </View>
      ) : null}
    </Card>
  );
}
