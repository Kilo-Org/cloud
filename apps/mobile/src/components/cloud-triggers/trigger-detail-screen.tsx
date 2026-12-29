/**
 * One trigger's screen: its saved configuration, the form that changes it, and
 * the deliveries it has taken.
 *
 * A trigger that runs as another member of the organization can only be changed
 * by them, and the screen then shows the configuration it cannot edit with the
 * reason, which is the rule the server enforces rather than a guess from a role.
 */

import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { type Href, useRouter } from 'expo-router';
import { View } from 'react-native';

import { getBuiltinModeLabelKey } from '@/components/agents/mode-options';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { type CloudTriggerDetail } from '@/lib/cloud-triggers/trigger-draft';
import { triggersListHref } from '@/lib/cloud-triggers/trigger-routes';
import { useCloudTrigger, useTriggerDeliveries } from '@/lib/cloud-triggers/use-cloud-triggers';
import { useTriggerProfiles } from '@/lib/cloud-triggers/use-trigger-options';
import { modelLabelFromCatalogue } from '@/lib/auto-model-name';
import { useAvailableModels } from '@/lib/hooks/use-available-models';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { trpcErrorVariant } from '@/lib/trpc-error';

import { TriggerDeliveries } from './trigger-deliveries';
import { TriggerEditPanel } from './trigger-edit-panel';
import { TriggerUrlCard } from './trigger-url-card';

const SKELETON_ROWS = [0, 1, 2];

function TriggerDetailSkeleton() {
  return (
    <View className="gap-3">
      {SKELETON_ROWS.map(row => (
        <Skeleton key={row} className="h-12 rounded-lg" />
      ))}
    </View>
  );
}

/**
 * What a trigger is, for the viewer who cannot change it. Every value is the
 * saved one, shown with the same labels the form uses; nothing here is
 * editable, so the rows carry no control.
 */
function ReadOnlyTrigger({
  detail,
  organizationId,
}: Readonly<{ detail: CloudTriggerDetail; organizationId?: string }>) {
  const { t } = useTranslation();
  const mode = detail.mode?.trim() ?? '';
  const model = detail.model?.trim() ?? '';
  const modelCatalogue = useAvailableModels(organizationId, 'shared_services', {
    enabled: model !== '',
  });
  return (
    <RowGroup>
      {detail.targetType === 'cloud_agent_chat' ? (
        <KvRow
          label={t('cloudAgent.triggers.chatIdLabel')}
          value={detail.cloudAgentSessionId ?? t('common.unknown')}
          valueDirection="ltr"
        />
      ) : (
        <KvRow label={t('common.repository')} value={detail.githubRepo ?? t('common.unknown')} />
      )}
      <KvRow
        label={t('cloudAgent.triggers.fieldActivation')}
        value={
          detail.activationMode === 'scheduled'
            ? t('common.scheduled')
            : t('cloudAgent.triggers.activationWebhook')
        }
        valueFace="text"
      />
      <KvRow
        label={t('common.agent')}
        value={mode === '' ? t('common.unknown') : t(getBuiltinModeLabelKey(mode) ?? mode)}
        valueFace="text"
      />
      <KvRow
        label={t('common.model')}
        value={
          model === '' ? t('common.unknown') : modelLabelFromCatalogue(modelCatalogue.models, model)
        }
        valueFace="text"
      />
    </RowGroup>
  );
}

export function TriggerDetailScreen({
  triggerId,
  organizationId,
}: Readonly<{ triggerId: string; organizationId?: string }>) {
  const { t } = useTranslation();
  const router = useRouter();
  const boundary = useOrgBoundary(organizationId);
  const isOrgScope = organizationId !== undefined;
  const scopeResolved = !isOrgScope || (!boundary.isResolving && boundary.org != null);
  const query = useCloudTrigger(triggerId, organizationId, scopeResolved);
  // The deliveries and model catalogue depend only on the trigger id and
  // resolved scope, not on the detail payload, so start them alongside the
  // detail fetch. TanStack Query deduplicates the child components' calls by
  // key. The profile scope does depend on the payload: only an editable Cloud
  // Agent trigger opens the form, and a trigger that runs as its creator reads
  // the caller's own profiles rather than the organization's.
  useTriggerDeliveries(triggerId, organizationId, scopeResolved);
  useAvailableModels(organizationId, 'shared_services', { enabled: scopeResolved });
  const editableWorkspaceTrigger =
    query.data != null && query.data.canEdit && query.data.targetType === 'cloud_agent';
  const profileOrganizationId = query.data?.executionUserId != null ? undefined : organizationId;
  useTriggerProfiles(
    editableWorkspaceTrigger ? profileOrganizationId : undefined,
    scopeResolved && editableWorkspaceTrigger
  );

  if (!scopeResolved) {
    return (
      <OrganizationBoundary
        title={t('cloudAgent.triggers.title')}
        organizationIdOverride={organizationId}
      />
    );
  }

  let body: ReactNode = null;
  const errorVariant = query.isError && query.data == null ? trpcErrorVariant(query.error) : null;
  const notFound = errorVariant === 'not-found';
  if (query.isPending) {
    body = <TriggerDetailSkeleton />;
  } else if (query.isError && query.data == null) {
    body = notFound ? (
      <QueryError variant="not-found" title={t('cloudAgent.triggers.detailNotFoundTitle')} />
    ) : (
      <QueryError
        placement="top"
        variant="server"
        title={t('cloudAgent.triggers.detailLoadFailedTitle')}
        message={t('cloudAgent.triggers.loadFailedDescription')}
        onRetry={() => void query.refetch()}
        isRetrying={query.isFetching}
      />
    );
  } else if (
    query.data.canEdit &&
    (query.data.targetType === 'cloud_agent' || query.data.targetType === 'cloud_agent_chat')
  ) {
    body = <TriggerEditPanel detail={query.data} organizationId={organizationId} />;
  } else {
    const editableTarget = query.data.canEdit;
    body = (
      <View className="gap-4">
        {editableTarget ? null : (
          // Nothing failed on this screen: the note explains why the values are
          // read-only, so it reads as the muted intro body, not as an error.
          <Text variant="muted">
            {query.data.canEditReason === 'creator_run'
              ? t('cloudAgent.triggers.cannotEditCreator')
              : t('cloudAgent.triggers.permissionDenied')}
          </Text>
        )}
        {query.data.activationMode === 'scheduled' ? null : (
          <TriggerUrlCard url={query.data.inboundUrl} />
        )}
        <ReadOnlyTrigger detail={query.data} organizationId={organizationId} />
        {editableTarget ? (
          // A legacy KiloClaw Chat trigger that this viewer may write is still
          // not a Cloud Agent one: this screen has no KiloClaw form, so it says
          // where the trigger is managed instead of offering the wrong one.
          <Text variant="caption">{t('common.manageOnWeb')}</Text>
        ) : null}
        <Section label={t('cloudAgent.triggers.deliveries')}>
          <TriggerDeliveries triggerId={query.data.triggerId} organizationId={organizationId} />
        </Section>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={triggerId}
        showBackButton
        onBack={() => {
          // POP_TO puts the list under this screen whether or not it is already
          // beneath (the create flow retires the form after the transition, a
          // deep link may have none), so Back always returns to the list the
          // trigger is a row of. `showBackButton` keeps the control painted on
          // a restored stack where the router reports no history to pop.
          router.dismissTo(triggersListHref(organizationId) as Href);
        }}
      />
      {notFound ? (
        body
      ) : (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          automaticallyAdjustKeyboardInsets
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {body}
        </TabScreenScrollView>
      )}
    </View>
  );
}
