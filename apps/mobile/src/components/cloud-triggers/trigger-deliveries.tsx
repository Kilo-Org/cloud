/**
 * What has arrived at a trigger: the inbound webhook calls and the scheduled
 * runs the worker captured, newest first.
 *
 * Each row names its own outcome rather than a colour, and a row whose run
 * produced a session offers that session, so an inbox of deliveries is also the
 * way into the runs they started.
 */

import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { getAgentSessionPath } from '@/components/agents/session-detail-routes';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Button } from '@/components/ui/button';
import { Workflow } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS, textActionTargetClass } from '@/lib/a11y/tap-target';
import { TRIGGER_DELIVERY_STATUS_KEYS } from '@/lib/cloud-triggers/delivery-detail';
import { type CloudTriggerDelivery } from '@/lib/cloud-triggers/trigger-draft';
import { useTriggerDeliveries } from '@/lib/cloud-triggers/use-cloud-triggers';
import { formatDate } from '@/lib/format';
import { cn, parseTimestamp } from '@/lib/utils';

import { TriggerDeliverySheet } from './trigger-delivery-sheet';

const STATUS_TONE = {
  captured: 'text-muted-foreground',
  inprogress: 'text-muted-foreground',
  success: 'text-foreground',
  failed: 'text-destructive',
} satisfies Record<CloudTriggerDelivery['processStatus'], string>;

const SKELETON_ROWS = [0, 1, 2];

function DeliveryRow({
  delivery,
  organizationId,
  onPress,
}: Readonly<{
  delivery: CloudTriggerDelivery;
  organizationId?: string;
  onPress: () => void;
}>) {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const at = parseTimestamp(delivery.timestamp);
  const hasTime = !Number.isNaN(at.getTime());
  // A const keeps the null check's narrowing inside the press handler.
  const sessionId = delivery.kiloSessionId;
  return (
    <View className="border-b-[0.5px] border-hair-soft">
      <Pressable
        accessibilityRole="button"
        onPress={onPress}
        className={cn('gap-1 py-2 active:opacity-70', ROW_TARGET_CLASS)}
      >
        <View className="flex-row items-center gap-2">
          <Text className={`text-sm font-medium ${STATUS_TONE[delivery.processStatus]}`}>
            {t(TRIGGER_DELIVERY_STATUS_KEYS[delivery.processStatus])}
          </Text>
          <Text variant="muted" className="min-w-0 flex-1 text-xs" numberOfLines={1}>
            {delivery.triggerSource === 'scheduled'
              ? t('common.scheduled')
              : t('cloudAgent.triggers.activationWebhook')}
            {hasTime
              ? ` · ${formatDate(at, i18n.language, { dateStyle: 'medium', timeStyle: 'short' })}`
              : ''}
          </Text>
        </View>
        {delivery.errorMessage === null ? null : (
          <Text className="text-xs text-destructive" numberOfLines={2}>
            {delivery.errorMessage}
          </Text>
        )}
      </Pressable>
      {sessionId === null ? null : (
        <Button
          variant="ghost"
          size="sm"
          className={cn('self-start px-0 justify-center', textActionTargetClass())}
          onPress={() => {
            // An organization trigger's run belongs to that organization: the
            // route carries the scope so the session opens in it instead of
            // re-keying from the personal one.
            router.push(getAgentSessionPath(sessionId, organizationId));
          }}
        >
          <Text>{t('cloudAgent.triggers.openSession')}</Text>
        </Button>
      )}
    </View>
  );
}

type DeliverySelection = {
  delivery: CloudTriggerDelivery;
  open: boolean;
};

export function TriggerDeliveries({
  triggerId,
  organizationId,
}: Readonly<{ triggerId: string; organizationId?: string }>) {
  const { t } = useTranslation();
  const query = useTriggerDeliveries(triggerId, organizationId, true);
  const [selection, setSelection] = useState<DeliverySelection | null>(null);

  if (query.isPending) {
    return (
      <View className="gap-2">
        {SKELETON_ROWS.map(row => (
          <Skeleton key={row} className="h-10 rounded-md" />
        ))}
      </View>
    );
  }
  if (query.isError) {
    return (
      <QueryError
        placement="top"
        variant="server"
        title={t('cloudAgent.triggers.deliveriesLoadFailedTitle')}
        onRetry={() => void query.refetch()}
        isRetrying={query.isFetching}
      />
    );
  }
  if (query.data.length === 0) {
    return (
      // The state is a block inside the section: it starts on the label's own
      // edge and takes the section's gap as its only air above it, so it reads
      // as part of the section instead of a centred card under it.
      <EmptyState
        align="start"
        placement="top"
        icon={Workflow}
        title={t('cloudAgent.triggers.deliveriesEmptyTitle')}
        description={t('cloudAgent.triggers.deliveriesEmptyDescription')}
      />
    );
  }
  return (
    <>
      <View>
        {query.data.map(delivery => (
          <DeliveryRow
            key={delivery.id}
            delivery={delivery}
            organizationId={organizationId}
            onPress={() => {
              setSelection({ delivery, open: true });
            }}
          />
        ))}
      </View>
      {selection === null ? null : (
        <TriggerDeliverySheet
          triggerId={triggerId}
          delivery={selection.delivery}
          organizationId={organizationId}
          visible={selection.open}
          onClose={() => {
            setSelection(current => (current === null ? null : { ...current, open: false }));
          }}
        />
      )}
    </>
  );
}
