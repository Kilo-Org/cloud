/* eslint-disable max-lines -- the sheet keeps its metadata, logs states, transcript rows, and request details together as one surface */
/**
 * One trigger delivery's details: its outcome and scope-preserving session
 * link, plus tabs for the Cloud Agent execution logs and the captured request.
 *
 * The captured headers and body come straight from the delivery row already
 * loaded by the deliveries list; execution logs and transcript are fetched
 * lazily only while this sheet is open.
 */

import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { toast } from 'sonner-native';

import { getAgentSessionPath } from '@/components/agents/session-detail-routes';
import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Workflow } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SelectableText } from '@/components/ui/selectable-text';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  formatRequestBody,
  formatRequestHeaders,
  isActiveTriggerProcessStatus,
  isTriggerLogsAccessError,
  readTriggerErrorLogs,
  readTriggerTranscript,
  TRIGGER_DELIVERY_STATUS_KEYS,
} from '@/lib/cloud-triggers/delivery-detail';
import {
  type CloudTriggerDelivery,
  type CloudTriggerRequestLogs,
} from '@/lib/cloud-triggers/trigger-draft';
import { useTriggerRequestLogs } from '@/lib/cloud-triggers/use-cloud-triggers';
import { formatDate } from '@/lib/format';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useDetailScreenBottomPadding } from '@/lib/screen-insets';
import { trpcErrorVariant } from '@/lib/trpc-error';
import { parseTimestamp } from '@/lib/utils';

type DeliveryDetailTab = 'logs' | 'request';

export type RequestLogsView = {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
  data: CloudTriggerRequestLogs | undefined;
  refetch: () => void;
};

type TriggerDeliverySheetViewProps = {
  delivery: CloudTriggerDelivery;
  organizationId?: string;
  visible: boolean;
  onClose: () => void;
  requestLogs: RequestLogsView;
  initialTab?: DeliveryDetailTab;
};

const SKELETON_ROWS = [0, 1, 2];

/**
 * The sheet's presentation, fed by either the live logs query or a
 * development fixture state. Kept separate so the design gate can render every
 * state without a backend.
 */
export function TriggerDeliverySheetView({
  delivery,
  organizationId,
  visible,
  onClose,
  requestLogs,
  initialTab = 'logs',
}: Readonly<TriggerDeliverySheetViewProps>) {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const bottomPadding = useDetailScreenBottomPadding();
  const [tab, setTab] = useState<DeliveryDetailTab>(initialTab);
  const at = parseTimestamp(delivery.timestamp);
  const hasTime = !Number.isNaN(at.getTime());
  const timeLabel = hasTime
    ? formatDate(at, i18n.language, { dateStyle: 'medium', timeStyle: 'short' })
    : t('common.unknown');
  const sessionId = delivery.kiloSessionId;
  const isScheduled = delivery.triggerSource === 'scheduled';
  const formattedHeaders = isScheduled ? null : formatRequestHeaders(delivery.headers);
  const formattedBody = isScheduled ? null : formatRequestBody(delivery.body);
  const entries = requestLogs.data ? readTriggerTranscript(requestLogs.data.transcript) : null;
  const errorLogs = requestLogs.data ? readTriggerErrorLogs(requestLogs.data.logs) : [];
  const active = isActiveTriggerProcessStatus(
    requestLogs.data?.processStatus ?? delivery.processStatus
  );

  const copyText = async (text: string) => {
    try {
      const copied = await Clipboard.setStringAsync(text);
      if (!copied) {
        toast.error(t('common.couldNotCopyToClipboard'));
        return;
      }
      announcingToast.success(t('common.copiedToClipboard'));
    } catch {
      toast.error(t('common.couldNotCopyToClipboard'));
    }
  };

  const roleLabel = (role: 'user' | 'assistant' | 'system'): string => {
    if (role === 'user') {
      return t('agentChat.messageDetails.roleUser');
    }
    if (role === 'assistant') {
      return t('agentChat.messageDetails.roleAssistant');
    }
    return t('preferences.appearanceSystem');
  };

  const renderLogs = () => {
    if (requestLogs.isPending) {
      return (
        <View className="gap-3">
          {SKELETON_ROWS.map(row => (
            <Skeleton key={row} className="h-16 rounded-lg" />
          ))}
        </View>
      );
    }
    if (requestLogs.isError) {
      const accessError = isTriggerLogsAccessError(requestLogs.error);
      const variant = trpcErrorVariant(requestLogs.error);
      if (accessError) {
        return <QueryError placement="top" variant={variant} compact />;
      }
      return (
        <QueryError
          placement="top"
          variant={variant}
          compact
          title={t('cloudAgent.triggers.deliveryDetail.logsLoadFailedTitle')}
          message={t('cloudAgent.triggers.loadFailedDescription')}
          onRetry={() => {
            requestLogs.refetch();
          }}
          isRetrying={requestLogs.isFetching}
        />
      );
    }
    const transcript = entries ?? { entries: [], incompleteMessageCount: 0 };
    if (
      transcript.entries.length === 0 &&
      errorLogs.length === 0 &&
      transcript.incompleteMessageCount === 0
    ) {
      return (
        <EmptyState
          placement="top"
          compact
          icon={Workflow}
          title={
            active
              ? t('cloudAgent.triggers.deliveryDetail.logsWaitingTitle')
              : t('cloudAgent.triggers.deliveryDetail.logsEmptyTitle')
          }
          description={
            active
              ? t('cloudAgent.triggers.deliveryDetail.logsWaitingDescription')
              : t('cloudAgent.triggers.deliveryDetail.logsEmptyDescription')
          }
        />
      );
    }
    return (
      <View className="gap-3">
        {transcript.incompleteMessageCount > 0 ? (
          <Text variant="caption">
            {t('cloudAgent.triggers.deliveryDetail.incompleteTranscript', {
              count: transcript.incompleteMessageCount,
            })}
          </Text>
        ) : null}
        {errorLogs.map((entry, index) => (
          <Card key={index} className="border border-danger-tile-border bg-danger-tile-bg">
            <Text direction="auto" className="text-sm text-destructive">
              {entry.content ? `${entry.message}: ${entry.content}` : entry.message}
            </Text>
          </Card>
        ))}
        {transcript.entries.map(entry => (
          <Card key={entry.id}>
            <Text variant="caption">{roleLabel(entry.role)}</Text>
            <SelectableText className="text-sm">{entry.text}</SelectableText>
          </Card>
        ))}
        <Button
          variant="outline"
          loading={requestLogs.isFetching}
          onPress={() => {
            requestLogs.refetch();
          }}
        >
          <Text>{t('common.refresh')}</Text>
        </Button>
      </View>
    );
  };

  const renderRequest = () => {
    if (isScheduled) {
      return (
        <Card>
          <Text variant="muted" className="text-left">
            {t('cloudAgent.triggers.deliveryDetail.scheduledDescription', {
              time: timeLabel,
            })}
          </Text>
        </Card>
      );
    }
    return (
      <View className="gap-6">
        {formattedHeaders === null ? (
          <Section label={t('cloudAgent.triggers.deliveryDetail.headers')}>
            <Text variant="muted">{t('cloudAgent.triggers.deliveryDetail.headersEmpty')}</Text>
          </Section>
        ) : (
          <Section
            label={t('cloudAgent.triggers.deliveryDetail.headers')}
            actionLabel={t('common.copy')}
            onActionPress={() => {
              void copyText(formattedHeaders);
            }}
          >
            <Card>
              <SelectableText className="font-mono-medium text-xs">
                {formattedHeaders}
              </SelectableText>
            </Card>
          </Section>
        )}
        {formattedBody === null ? (
          <Section label={t('cloudAgent.triggers.deliveryDetail.body')}>
            <Text variant="muted">{t('cloudAgent.triggers.deliveryDetail.bodyEmpty')}</Text>
          </Section>
        ) : (
          <Section
            label={t('cloudAgent.triggers.deliveryDetail.body')}
            actionLabel={t('common.copy')}
            onActionPress={() => {
              void copyText(formattedBody);
            }}
          >
            <Card>
              <SelectableText className="font-mono-medium text-xs">{formattedBody}</SelectableText>
            </Card>
          </Section>
        )}
      </View>
    );
  };

  return (
    <SessionPageSheet visible={visible} onClose={onClose} dismissible>
      <SheetHeader
        title={t('cloudAgent.triggers.deliveryDetail.title')}
        variant="close"
        topInset="ios-page-sheet"
        onDone={onClose}
      />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        contentContainerStyle={{ paddingBottom: bottomPadding }}
      >
        <Section label={t('common.details')}>
          <RowGroup>
            <KvRow
              label={t('common.status')}
              value={t(TRIGGER_DELIVERY_STATUS_KEYS[delivery.processStatus])}
              valueFace="text"
            />
            <KvRow
              label={t('securityAgent.findingDetails.source')}
              value={
                isScheduled ? t('common.scheduled') : t('cloudAgent.triggers.activationWebhook')
              }
              valueFace="text"
            />
            <KvRow
              label={t('modelChat.localModels.tools.time')}
              value={timeLabel}
              valueFace="text"
            />
          </RowGroup>
          {delivery.errorMessage === null ? null : (
            <Card className="border border-danger-tile-border bg-danger-tile-bg">
              <Text direction="auto" className="text-sm text-destructive">
                {delivery.errorMessage}
              </Text>
            </Card>
          )}
          {sessionId === null ? null : (
            <Button
              variant="outline"
              testID="trigger-delivery-sheet-open-session"
              onPress={() => {
                router.push(getAgentSessionPath(sessionId, organizationId));
              }}
            >
              <Text>{t('cloudAgent.triggers.openSession')}</Text>
            </Button>
          )}
        </Section>
        <View className="gap-3">
          <SegmentedControl<DeliveryDetailTab>
            accessibilityLabel={t('cloudAgent.triggers.deliveryDetail.tabAccessibility')}
            options={[
              { value: 'logs', label: t('cloudAgent.triggers.deliveryDetail.logsTab') },
              { value: 'request', label: t('cloudAgent.triggers.deliveryDetail.requestTab') },
            ]}
            value={tab}
            onChange={setTab}
            semantics="tabs"
          />
          {tab === 'logs' ? renderLogs() : renderRequest()}
        </View>
      </ScrollView>
    </SessionPageSheet>
  );
}

type TriggerDeliverySheetProps = {
  triggerId: string;
  delivery: CloudTriggerDelivery;
  organizationId?: string;
  visible: boolean;
  onClose: () => void;
};

/**
 * The live delivery detail sheet. Execution logs are fetched only while the
 * sheet is visible, with the trigger's personal or organization scope.
 */
export function TriggerDeliverySheet({
  triggerId,
  delivery,
  organizationId,
  visible,
  onClose,
}: Readonly<TriggerDeliverySheetProps>) {
  const requestLogs = useTriggerRequestLogs({
    triggerId,
    requestId: delivery.id,
    organizationId,
    enabled: visible,
  });
  return (
    <TriggerDeliverySheetView
      delivery={delivery}
      organizationId={organizationId}
      visible={visible}
      onClose={onClose}
      requestLogs={requestLogs}
    />
  );
}
