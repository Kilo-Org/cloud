import { type TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ConfigureRow } from '@/components/ui/configure-row';
import { Button } from '@/components/ui/button';
import { GitBranch, X } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { type StackedWorkspaceTarget } from '@/lib/picker-bridge';
import { cn } from '@/lib/utils';

import { type StackedWorkspacePreflight } from './stacked-workspace-preflight';

type NewSessionStackedWorkspaceSectionProps = {
  target: StackedWorkspaceTarget | null;
  preflight: StackedWorkspacePreflight;
  isRetrying: boolean;
  disabled?: boolean;
  onOpenPicker: () => void;
  onClear: () => void;
  onRetry: () => void;
};

function statusLine(
  preflight: StackedWorkspacePreflight,
  t: TFunction
): { text: string; tone: 'muted' | 'warn' | 'danger' } | null {
  switch (preflight.status) {
    case 'idle': {
      return null;
    }
    case 'checking': {
      return { text: t('agentChat.stackedWorkspace.preflightChecking'), tone: 'muted' };
    }
    case 'ready': {
      return {
        text: t('agentChat.stackedWorkspace.stackingOn', {
          repository: preflight.source.repository,
          branch: preflight.source.branch,
        }),
        tone: 'muted',
      };
    }
    case 'unpushed': {
      return {
        text: t('agentChat.stackedWorkspace.preflightUnpushed', {
          branch: preflight.source.branch,
        }),
        tone: 'warn',
      };
    }
    case 'refused': {
      return {
        text: preflight.message || t('agentChat.stackedWorkspace.preflightRefused'),
        tone: 'danger',
      };
    }
    case 'error': {
      return {
        text: preflight.message || t('agentChat.stackedWorkspace.preflightError'),
        tone: 'danger',
      };
    }
    default: {
      return null;
    }
  }
}

/**
 * The new-session form's Stacked workspace block: chooses an existing
 * workspace to stack on, shows the preflight verdict, and clears the choice.
 */
export function NewSessionStackedWorkspaceSection({
  target,
  preflight,
  isRetrying,
  disabled = false,
  onOpenPicker,
  onClear,
  onRetry,
}: Readonly<NewSessionStackedWorkspaceSectionProps>) {
  const { t } = useTranslation();
  const status = statusLine(preflight, t);
  const title = target ? target.name : t('agentChat.stackedWorkspace.pickWorkspace');
  const subtitle = target
    ? (target.branch ?? t('common.unknown'))
    : t('agentChat.stackedWorkspace.pickWorkspaceDescription');

  return (
    <Section label={t('agentChat.stackedWorkspace.sectionTitle')}>
      <RowGroup>
        <ConfigureRow
          icon={GitBranch}
          title={title}
          subtitle={subtitle}
          variant="navigation"
          onPress={onOpenPicker}
          disabled={disabled}
          accessibilityLabel={title}
          testID="new-session-stacked-workspace-picker"
        />
        {target !== null ? (
          <ConfigureRow
            icon={X}
            title={t('agentChat.stackedWorkspace.clearWorkspace')}
            variant="action"
            onPress={onClear}
            disabled={disabled}
            accessibilityLabel={t('agentChat.stackedWorkspace.clearWorkspace')}
            testID="new-session-stacked-workspace-clear"
          />
        ) : null}
      </RowGroup>
      {status !== null ? (
        <View className="gap-2">
          <Text
            className={cn(
              'text-sm',
              status.tone === 'warn' && 'text-warn',
              status.tone === 'danger' && 'text-destructive',
              status.tone === 'muted' && 'text-muted-foreground'
            )}
            testID="new-session-stacked-workspace-status"
          >
            {status.text}
          </Text>
          {preflight.status === 'error' ? (
            <Button
              variant="outline"
              size="sm"
              onPress={onRetry}
              disabled={isRetrying}
              loading={isRetrying}
              accessibilityLabel={t('common.retry')}
            >
              {t('common.retry')}
            </Button>
          ) : null}
        </View>
      ) : null}
    </Section>
  );
}
