import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ChoiceRow } from '@/components/ui/choice-row';
import { AlertCircle, Users } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import { type BitbucketIntegrationStatus } from '@/lib/code-reviewer-bitbucket';
import { useSelectBitbucketWorkspace } from '@/lib/hooks/use-bitbucket';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { assertSurfaceFailureHandled, type SurfaceFeedback } from '@/lib/surface-feedback';

type WorkspaceSelectionStatus = Extract<
  BitbucketIntegrationStatus,
  { status: 'workspace_selection_required' }
>;
type WorkspacePickerStatus = Pick<
  WorkspaceSelectionStatus,
  'canSelectWorkspace' | 'availableWorkspaces'
>;
type BitbucketWorkspace = WorkspacePickerStatus['availableWorkspaces'][number];

/** Why selecting a workspace failed; the sentence renders inline above the action. */
type WorkspaceSelectionFailure = {
  readonly kind: 'select-failed';
  readonly message: string;
};

type BitbucketWorkspacePickerViewProps = Readonly<{
  organizationName: string;
  status: WorkspacePickerStatus;
  selectedWorkspaceKey: string;
  onSelectWorkspace: (key: string) => void;
  feedback: SurfaceFeedback<WorkspaceSelectionFailure>;
  onSelect: () => void;
}>;

function workspaceKey(workspace: Pick<BitbucketWorkspace, 'uuid' | 'slug'>): string {
  return `${workspace.uuid}:${workspace.slug}`;
}

function WorkspaceSelectionFailureStatus({
  feedback,
}: Readonly<{ feedback: SurfaceFeedback<WorkspaceSelectionFailure> }>) {
  switch (feedback.status) {
    case 'failed': {
      return <AccessibleStatus message={feedback.failure.message} className="text-sm" />;
    }
    case 'idle':
    case 'pending':
    case 'succeeded': {
      return null;
    }
    default: {
      return assertSurfaceFailureHandled(feedback);
    }
  }
}

/**
 * The workspace selection body for a pending Bitbucket OAuth authorization.
 * Waiting-on-authorizer and no-workspaces states are whole states, while the
 * selectable state keeps its rows, failure line and action in one block so a
 * refused selection never shifts the list.
 */
export function BitbucketWorkspacePickerView({
  organizationName,
  status,
  selectedWorkspaceKey,
  onSelectWorkspace,
  feedback,
  onSelect,
}: BitbucketWorkspacePickerViewProps) {
  const { t } = useTranslation();
  const submitting = feedback.status === 'pending';

  if (!status.canSelectWorkspace) {
    return (
      <EmptyState
        icon={Users}
        title={t('codeReviewer.bitbucketWorkspacePicker.waitingTitle')}
        description={t('codeReviewer.bitbucketWorkspacePicker.waitingDescription')}
        placement="top"
        align="start"
      />
    );
  }

  if (status.availableWorkspaces.length === 0) {
    return (
      <EmptyState
        icon={AlertCircle}
        title={t('codeReviewer.bitbucketWorkspacePicker.emptyTitle')}
        description={t('codeReviewer.bitbucketWorkspacePicker.emptyDescription')}
        placement="top"
        align="start"
      />
    );
  }

  const selectedWorkspace = status.availableWorkspaces.find(
    workspace => workspaceKey(workspace) === selectedWorkspaceKey
  );

  return (
    <View className="gap-5">
      <Card>
        <Text variant="muted" className="text-sm">
          {t('codeReviewer.bitbucketWorkspacePicker.description', {
            organization: organizationName,
          })}
        </Text>
      </Card>
      <RowGroup>
        {status.availableWorkspaces.map(workspace => {
          const key = workspaceKey(workspace);
          return (
            <ChoiceRow
              key={key}
              label={workspace.name}
              description={workspace.slug}
              selected={selectedWorkspaceKey === key}
              disabled={submitting}
              onPress={() => {
                onSelectWorkspace(key);
              }}
            />
          );
        })}
      </RowGroup>
      <WorkspaceSelectionFailureStatus feedback={feedback} />
      <Button
        disabled={submitting || selectedWorkspace === undefined}
        loading={submitting}
        onPress={onSelect}
      >
        <Text>{t('codeReviewer.bitbucketWorkspacePicker.select')}</Text>
      </Button>
    </View>
  );
}

/**
 * Lets the authorizing owner or billing manager finish a pending Bitbucket
 * OAuth connection by choosing the workspace Kilo should use. The mutation
 * refreshes every Bitbucket read and reconciles the audit log, so success is
 * shown by the sheet moving on rather than by local state here.
 */
export function BitbucketWorkspacePicker({
  scope,
  organizationName,
  status,
}: Readonly<{
  scope: string;
  organizationName: string;
  status: WorkspacePickerStatus;
}>) {
  const { t } = useTranslation();
  const { feedback, begin, clearWhere } = useSurfaceFeedback<WorkspaceSelectionFailure>();
  const selectWorkspace = useSelectBitbucketWorkspace(scope);
  const [selectedWorkspaceKey, setSelectedWorkspaceKey] = useState(() => {
    const first = status.availableWorkspaces[0];
    return first === undefined ? '' : workspaceKey(first);
  });
  const selectedWorkspace = status.availableWorkspaces.find(
    workspace => workspaceKey(workspace) === selectedWorkspaceKey
  );

  const submit = () => {
    if (selectedWorkspace === undefined) {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    void (async () => {
      try {
        await selectWorkspace.mutateAsync({
          workspaceUuid: selectedWorkspace.uuid,
          workspaceSlug: selectedWorkspace.slug,
        });
        if (attempt.owns()) {
          attempt.succeed();
        }
      } catch {
        if (attempt.owns()) {
          attempt.fail({
            kind: 'select-failed',
            message: t('codeReviewer.bitbucketWorkspacePicker.selectFailed'),
          });
        }
      }
    })();
  };

  return (
    <BitbucketWorkspacePickerView
      organizationName={organizationName}
      status={status}
      selectedWorkspaceKey={selectedWorkspaceKey}
      onSelectWorkspace={key => {
        clearWhere(() => true);
        setSelectedWorkspaceKey(key);
      }}
      feedback={feedback}
      onSelect={submit}
    />
  );
}
