import { type TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { AlertCircle, GitBranch } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';

import {
  stackedWorkspaceCandidateLabel,
  type StackedWorkspaceErrorState,
  type StackedWorkspaceSelectionState,
} from './stacked-workspace-state';

type StackedWorkspaceRowProps = {
  state: StackedWorkspaceSelectionState;
  onOpenPicker: () => void;
  onRemove: () => void;
};

function errorMessage(state: StackedWorkspaceErrorState, t: TFunction): string {
  if (state.reason === 'unpushed') {
    return t('agentChat.newSession.stackedWorkspaceUnpushed');
  }
  if (state.reason === 'ip-allow-list') {
    return state.message ?? t('agentChat.newSession.stackedWorkspaceIpAllowList');
  }
  if (state.reason === 'refused') {
    return state.message ?? t('agentChat.newSession.stackedWorkspaceRefused');
  }
  return t('agentChat.newSession.stackedWorkspaceUnavailable');
}

function stackedSubtitle(repository: string, prNumber: number | null, t: TFunction): string {
  const parts = [t('agentChat.newSession.stackedWorkspaceLockedRepository', { repository })];
  if (prNumber !== null) {
    parts.push(t('agentChat.newSession.stackedWorkspacePr', { number: prNumber }));
  }
  return parts.join(' · ');
}

/**
 * The new-session form's stacked-workspace field: the picker trigger when
 * nothing is chosen, the preflight wait, the locked parent branch and its
 * repository, or the refusal that keeps Start disabled.
 */
export function StackedWorkspaceRow({
  state,
  onOpenPicker,
  onRemove,
}: Readonly<StackedWorkspaceRowProps>) {
  const { t } = useTranslation();
  const removeAction = {
    kind: 'action' as const,
    label: t('common.remove'),
    onPress: onRemove,
    tone: 'neutral' as const,
    testID: 'stacked-workspace-remove',
  };

  if (state.status === 'idle') {
    return (
      <RowGroup leadingTile>
        <RowFrame
          icon={GitBranch}
          title={t('agentChat.newSession.stackedWorkspaceChoose')}
          subtitle={{ text: t('agentChat.newSession.stackedWorkspaceHint') }}
          trailing={{ kind: 'chevron' }}
          onPress={onOpenPicker}
          testID="stacked-workspace-trigger"
        />
      </RowGroup>
    );
  }

  if (state.status === 'loading') {
    return (
      <RowGroup leadingTile>
        <RowFrame
          iconContent={<ActivityIndicator accessibilityLabel={t('common.loading')} />}
          title={stackedWorkspaceCandidateLabel(state.candidate)}
          subtitle={{ text: t('agentChat.newSession.stackedWorkspaceChecking') }}
          trailing={removeAction}
          accessibilityState={{ busy: true }}
          testID="stacked-workspace-loading"
        />
      </RowGroup>
    );
  }

  if (state.status === 'ready') {
    return (
      <RowGroup leadingTile>
        <RowFrame
          icon={GitBranch}
          title={state.source.branch}
          subtitle={{
            text: stackedSubtitle(state.source.repository, state.source.prNumber, t),
            numberOfLines: 2,
          }}
          trailing={removeAction}
          onPress={onOpenPicker}
          pressTarget="content"
          contentAccessibilityLabel={t('agentChat.newSession.stackedWorkspaceChange', {
            branch: state.source.branch,
          })}
          testID="stacked-workspace-ready"
        />
      </RowGroup>
    );
  }

  return (
    <RowGroup leadingTile>
      <RowFrame
        icon={AlertCircle}
        title={stackedWorkspaceCandidateLabel(state.candidate)}
        subtitle={{
          text: errorMessage(state, t),
          numberOfLines: 2,
          className: 'text-destructive',
        }}
        trailing={removeAction}
        onPress={onOpenPicker}
        pressTarget="content"
        contentAccessibilityLabel={t('agentChat.newSession.stackedWorkspaceChange', {
          branch: stackedWorkspaceCandidateLabel(state.candidate),
        })}
        testID="stacked-workspace-error"
      />
    </RowGroup>
  );
}
