import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { useConfirmDialog } from '@/components/ui/dialog';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { type BitbucketIntegrationStatus } from '@/lib/code-reviewer-bitbucket';
import { useDisconnectBitbucket, useSelectBitbucketWorkspace } from '@/lib/hooks/use-bitbucket';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { readTrpcServerMessage } from '@/lib/trpc-error';

type OAuthIntegrationStatus = Extract<BitbucketIntegrationStatus, { method: 'oauth' }>;

/**
 * The two OAuth states that still need a person to finish recovering the
 * connection: choosing a workspace the authorization may use, or disconnecting
 * and reconnecting an authorization whose credential no longer works.
 */
type OAuthAttentionNarrowStatus = Extract<
  OAuthIntegrationStatus,
  { status: 'workspace_selection_required' | 'reconnect_required' }
>;

type WorkspaceSelectionStatus = Extract<
  OAuthIntegrationStatus,
  { status: 'workspace_selection_required' }
>;
type ReconnectRequiredStatus = Extract<OAuthIntegrationStatus, { status: 'reconnect_required' }>;

export type BitbucketOAuthAttentionStatus =
  | (Omit<WorkspaceSelectionStatus, 'integrationId'> & { integrationId: string | null })
  | (Omit<ReconnectRequiredStatus, 'integrationId'> & { integrationId: string | null });

export function isBitbucketOAuthAttentionStatus(
  status: BitbucketIntegrationStatus | undefined
): status is OAuthAttentionNarrowStatus {
  return (
    status?.method === 'oauth' &&
    (status.status === 'workspace_selection_required' || status.status === 'reconnect_required')
  );
}

function workspaceKey(workspace: { uuid: string; slug: string }): string {
  return `${workspace.uuid}:${workspace.slug}`;
}

function failureMessage(error: unknown, fallback: string): string {
  const message = readTrpcServerMessage(error)?.trim();
  return message !== undefined && message.length > 0 ? message : fallback;
}

type OAuthManagementFailure = { readonly kind: 'mutation-failed'; readonly message: string };

function OAuthNotice({ title, description }: Readonly<{ title: string; description: string }>) {
  return (
    <View className="gap-1">
      <Text className="text-sm font-medium">{title}</Text>
      <Text variant="muted" className="text-sm">
        {description}
      </Text>
    </View>
  );
}

type BitbucketOAuthManagementProps = Readonly<{
  scope: string;
  status: BitbucketOAuthAttentionStatus;
}>;

/**
 * The native Bitbucket OAuth workspace selection and recovery surface. It owns
 * the workspace picker, the waiting-on-another-user and no-workspaces notices,
 * the reconnect guidance, and the destructive disconnect both recovery paths
 * need. `BitbucketConnectSheet` renders it inline; `BitbucketOAuthSheet` wraps
 * it in the shared native sheet for the reviewer overview.
 */
export function BitbucketOAuthManagement(props: BitbucketOAuthManagementProps) {
  const { scope, status } = props;
  // Keyed to the connection state so a failure or in-flight request from an
  // earlier status and scope cannot publish over the current one.
  return (
    <BitbucketOAuthManagementSurface
      key={`${scope}:${status.status}:${status.integrationId ?? 'none'}`}
      {...props}
    />
  );
}

function BitbucketOAuthManagementSurface({ scope, status }: BitbucketOAuthManagementProps) {
  const { t } = useTranslation();
  const selectWorkspace = useSelectBitbucketWorkspace(scope);
  const disconnect = useDisconnectBitbucket(scope);
  const { confirm, dialog } = useConfirmDialog();
  const { feedback, begin } = useSurfaceFeedback<OAuthManagementFailure>();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const availableWorkspaces =
    status.status === 'workspace_selection_required' ? status.availableWorkspaces : [];
  const selectedWorkspace =
    availableWorkspaces.find(workspace => workspaceKey(workspace) === selectedKey) ??
    availableWorkspaces[0];
  const selecting = selectWorkspace.isPending;
  const disconnecting = disconnect.isPending;
  const canDisconnect = status.canManage && Boolean(status.integrationId);
  const failure = feedback.status === 'failed' ? feedback.failure.message : null;

  const submitWorkspace = () => {
    if (
      status.status !== 'workspace_selection_required' ||
      !status.canManage ||
      disconnecting ||
      selectedWorkspace === undefined
    ) {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    const { uuid, slug } = selectedWorkspace;
    void (async () => {
      try {
        await selectWorkspace.mutateAsync({
          workspaceUuid: uuid,
          workspaceSlug: slug,
        });
        attempt.succeed();
      } catch (error) {
        if (attempt.owns()) {
          attempt.fail({
            kind: 'mutation-failed',
            message: failureMessage(error, t('codeReviewer.bitbucketOAuth.selectFailed')),
          });
        }
      }
    })();
  };

  const performDisconnect = () => {
    const integrationId = status.integrationId;
    if (!canDisconnect || !integrationId || selecting) {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    void (async () => {
      try {
        await disconnect.mutateAsync({ integrationId });
        attempt.succeed();
      } catch (error) {
        if (attempt.owns()) {
          attempt.fail({
            kind: 'mutation-failed',
            message: failureMessage(error, t('codeReviewer.bitbucketOAuth.disconnectFailed')),
          });
        }
      }
    })();
  };

  const requestDisconnect = () => {
    if (!canDisconnect) {
      return;
    }
    confirm({
      title: t('codeReviewer.bitbucketOAuth.disconnectTitle'),
      message: t('codeReviewer.bitbucketOAuth.disconnectMessage'),
      confirmLabel: t('integrations.disconnect'),
      onConfirm: performDisconnect,
    });
  };

  let content: ReactNode = null;
  if (status.status === 'workspace_selection_required') {
    if (!status.canManage) {
      content = (
        <OAuthNotice
          title={t('codeReviewer.bitbucketOAuth.readOnlyTitle')}
          description={t('codeReviewer.bitbucketOAuth.readOnlyWorkspaceSelection')}
        />
      );
    } else if (!status.canSelectWorkspace) {
      content = (
        <OAuthNotice
          title={t('codeReviewer.bitbucketOAuth.waitingOtherUserTitle')}
          description={t('codeReviewer.bitbucketOAuth.waitingOtherUserDescription')}
        />
      );
    } else if (availableWorkspaces.length === 0) {
      content = (
        <OAuthNotice
          title={t('codeReviewer.bitbucketOAuth.noWorkspacesTitle')}
          description={t('codeReviewer.bitbucketOAuth.noWorkspacesDescription')}
        />
      );
    } else {
      content = (
        <>
          <View className="gap-1">
            <Text className="text-base font-semibold">
              {t('codeReviewer.bitbucketOAuth.chooseWorkspaceTitle')}
            </Text>
            <Text variant="muted" className="text-sm">
              {t('codeReviewer.bitbucketOAuth.chooseWorkspaceDescription')}
            </Text>
          </View>
          <RadioGroup label={t('codeReviewer.bitbucketOAuth.workspaceGroupLabel')}>
            <RowGroup>
              {availableWorkspaces.map(workspace => {
                const key = workspaceKey(workspace);
                return (
                  <ChoiceRow
                    key={key}
                    label={workspace.name}
                    description={workspace.slug}
                    selected={
                      selectedWorkspace !== undefined && workspaceKey(selectedWorkspace) === key
                    }
                    disabled={selecting || disconnecting}
                    onPress={() => {
                      setSelectedKey(key);
                    }}
                  />
                );
              })}
            </RowGroup>
          </RadioGroup>
          <Button
            disabled={selecting || disconnecting || selectedWorkspace === undefined}
            loading={selecting}
            onPress={submitWorkspace}
          >
            <Text>{t('codeReviewer.bitbucketOAuth.selectWorkspace')}</Text>
          </Button>
        </>
      );
    }
  } else if (!status.canManage) {
    content = (
      <OAuthNotice
        title={t('codeReviewer.bitbucketOAuth.readOnlyTitle')}
        description={t('codeReviewer.bitbucketOAuth.readOnlyReconnect')}
      />
    );
  } else {
    content = (
      <OAuthNotice
        title={t('codeReviewer.bitbucketOAuth.attentionTitle')}
        description={t('codeReviewer.bitbucketOAuth.reconnectDescription')}
      />
    );
  }

  return (
    <View className="gap-4">
      {content}
      <AccessibleStatus message={failure} className="text-sm" />
      {canDisconnect ? (
        <Button
          variant="outline-destructive"
          disabled={selecting || disconnecting}
          loading={disconnecting}
          onPress={requestDisconnect}
        >
          <Text>{t('integrations.disconnect')}</Text>
        </Button>
      ) : null}
      {dialog}
    </View>
  );
}

/**
 * The reviewer overview's OAuth attention sheet: the shared native sheet around
 * `BitbucketOAuthManagement`, so the overview can open workspace selection and
 * reconnect guidance without leaving the screen or nesting a sheet inside one.
 */
export function BitbucketOAuthSheet({
  visible,
  onClose,
  scope,
  status,
}: Readonly<{
  visible: boolean;
  onClose: () => void;
  scope: string;
  status: BitbucketOAuthAttentionStatus;
}>) {
  const { t } = useTranslation();
  const { bottom } = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();

  return (
    <Sheet visible={visible} onClose={onClose} dismissGestures={false}>
      <View className="bg-background" style={{ paddingBottom: bottom }}>
        <SheetHeader
          title={t('codeReviewer.bitbucketOAuth.title')}
          variant="close"
          topInset="never"
          underHandle
          onDone={onClose}
          surfaceClassName="bg-background"
        />
        <ScrollView
          className="bg-background"
          style={{ maxHeight: Math.round(windowHeight * 0.75) }}
          contentContainerClassName={SCREEN_BODY_CLASS}
        >
          <BitbucketOAuthManagement scope={scope} status={status} />
        </ScrollView>
      </View>
    </Sheet>
  );
}
