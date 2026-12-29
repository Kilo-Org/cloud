import { type Href, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Pressable } from 'react-native';
import {
  type CloudAgentWorktreeId,
  cloudAgentWorktreeIdSchema,
} from '@kilocode/session-ingest-contracts';

import { ConfigureRow } from '@/components/ui/configure-row';
import { AlertCircle, GitBranch } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { LINE_ACTION_BOX_CLASS } from '@/lib/a11y/tap-target';
import { cn } from '@/lib/utils';

import { buildStackedSessionHref, type StackedWorkspaceStatus } from './new-session-prefill';
import { useStackedWorkspaceSource } from './use-stacked-workspace-source';

type StartStackedSessionRowProps = {
  worktreeId: string | null | undefined;
  organizationId: string | undefined;
  onClose: () => void;
};

/**
 * Personal Cloud Agent sessions with a workspace can start a child session
 * stacked on that workspace's branch. The row preflights the parent source
 * through the personal procedure and opens the new-session composer with the
 * resolved target.
 */
export function StartStackedSessionRow({
  worktreeId,
  organizationId,
  onClose,
}: Readonly<StartStackedSessionRowProps>) {
  if (organizationId !== undefined) {
    return null;
  }
  const parsed = cloudAgentWorktreeIdSchema.safeParse(worktreeId);
  if (!parsed.success) {
    return null;
  }
  return <StartStackedSessionRowContent worktreeId={parsed.data} onClose={onClose} />;
}

function StartStackedSessionRowContent({
  worktreeId,
  onClose,
}: Readonly<{ worktreeId: CloudAgentWorktreeId; onClose: () => void }>) {
  const { t } = useTranslation();
  const router = useRouter();
  const query = useStackedWorkspaceSource({ worktreeId, enabled: true });
  const source = query.source;
  let status: StackedWorkspaceStatus = 'loading';
  if (query.isError) {
    status = 'error';
  } else if (source !== undefined) {
    status = source.basePushed ? 'ready' : 'unpushed';
  }

  const title = t('agentChat.newSession.startStackedSession');
  if (status === 'loading') {
    return (
      <ConfigureRow
        icon={GitBranch}
        title={title}
        subtitle={t('agentChat.newSession.stackedPreflightLoading')}
        subtitleNumberOfLines={2}
        disabled
        testID="start-stacked-session-row"
      />
    );
  }
  if (status === 'error') {
    const message = query.refusalMessage ?? t('agentChat.newSession.stackedPreflightError');
    return (
      <ConfigureRow
        icon={AlertCircle}
        tone="danger"
        title={title}
        subtitle={message}
        subtitleNumberOfLines={2}
        trailing={
          <Pressable
            onPress={() => {
              void query.refetch();
            }}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('common.retry')}
            className={cn(
              LINE_ACTION_BOX_CLASS,
              'items-center justify-center px-2 active:opacity-70'
            )}
          >
            <Text className="text-sm font-medium text-primary">{t('common.retry')}</Text>
          </Pressable>
        }
        trailingIsTarget
        testID="start-stacked-session-row"
      />
    );
  }
  if (status === 'unpushed' || source === undefined) {
    return (
      <ConfigureRow
        icon={GitBranch}
        tone="warn"
        title={title}
        subtitle={t('agentChat.newSession.stackedPreflightUnpushed', {
          branch: source?.branch ?? '',
        })}
        subtitleNumberOfLines={2}
        disabled
        testID="start-stacked-session-row"
      />
    );
  }
  return (
    <ConfigureRow
      icon={GitBranch}
      title={title}
      subtitle={t('agentChat.newSession.startStackedSessionSubtitle', {
        repository: source.repository,
        branch: source.branch,
      })}
      subtitleNumberOfLines={2}
      onPress={() => {
        onClose();
        router.push(
          buildStackedSessionHref({
            worktreeId,
            branch: source.branch,
            repository: source.repository,
            prNumber: source.prNumber,
          }) as Href
        );
      }}
      testID="start-stacked-session-row"
    />
  );
}
