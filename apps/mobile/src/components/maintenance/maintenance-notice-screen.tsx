import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { AlertTriangle, RotateCcw, Wrench } from '@/components/ui/icons';
import { ScreenFooter } from '@/components/ui/screen-footer';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { formatDate, formatList } from '@/lib/format';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  isMaintenanceWindowUpcoming,
  type MaintenanceWindow,
  maintenanceWindowSetKey,
  recordMaintenanceDismissed,
} from '@/lib/maintenance-windows';
import { useTRPC } from '@/lib/trpc';
import { cn, parseTimestamp } from '@/lib/utils';

const DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
};

type MaintenanceNoticeViewProps = Readonly<{
  windows: readonly MaintenanceWindow[] | undefined;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  onDismiss: () => void;
}>;

function MaintenanceLoadingView({ label }: Readonly<{ label: string }>) {
  return (
    <View className="gap-3">
      <Text variant="muted">{label}</Text>
      <Card accessibilityLabel={label}>
        <Skeleton className="h-5 w-40 rounded" />
        <Skeleton className="h-4 w-full rounded" />
        <Skeleton className="h-4 w-48 rounded" />
      </Card>
    </View>
  );
}

function MaintenanceNoticeCard({
  window: window_,
  locale,
  nowMs,
}: Readonly<{ window: MaintenanceWindow; locale: string; nowMs: number }>) {
  const { t } = useTranslation();
  const upcoming = isMaintenanceWindowUpcoming(window_, nowMs);
  const start = formatDate(parseTimestamp(window_.starts_at), locale, DATE_TIME_OPTIONS);
  const end = formatDate(parseTimestamp(window_.ends_at), locale, DATE_TIME_OPTIONS);
  const services = formatList(window_.affected_services, locale);
  return (
    <Card>
      <Text className="font-semibold text-foreground">
        {t('maintenance.heading', {
          phase: t(upcoming ? 'maintenance.scheduled' : 'maintenance.inProgress'),
          title: window_.title,
        })}
      </Text>
      <Text variant="muted" className="text-sm">
        {t('common.timeRange', { start, end })}
      </Text>
      <Text variant="muted" className="text-sm">
        {t('maintenance.affectedServices', { services })}
      </Text>
      {window_.body.trim().length > 0 ? <Text className="text-sm">{window_.body}</Text> : null}
    </Card>
  );
}

export function MaintenanceNoticeView({
  windows,
  isLoading,
  isError,
  onRetry,
  onDismiss,
}: MaintenanceNoticeViewProps) {
  const { t, i18n } = useTranslation();
  const nowMs = Date.now();

  let content: ReactNode = null;
  if (isLoading) {
    content = <MaintenanceLoadingView label={t('maintenance.loading')} />;
  } else if (isError) {
    content = (
      <EmptyState
        placement="static"
        inset="none"
        icon={AlertTriangle}
        title={t('maintenance.errorTitle')}
        description={t('maintenance.errorDescription')}
        action={<StateAction label={t('common.retry')} icon={RotateCcw} onPress={onRetry} />}
      />
    );
  } else if (windows === undefined || windows.length === 0) {
    content = (
      <EmptyState
        placement="static"
        inset="none"
        icon={Wrench}
        title={t('maintenance.emptyTitle')}
        description={t('maintenance.emptyDescription')}
      />
    );
  } else {
    content = (
      <View className="gap-4">
        {windows.map(window_ => (
          <MaintenanceNoticeCard
            key={window_.id}
            window={window_}
            locale={i18n.language}
            nowMs={nowMs}
          />
        ))}
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('maintenance.title')} modal showBackButton={false} />
      <ScrollView
        className="flex-1"
        contentContainerClassName={cn(SCREEN_BODY_CLASS, 'flex-grow')}
        showsVerticalScrollIndicator={false}
      >
        {content}
      </ScrollView>
      <ScreenFooter>
        <Button
          size="lg"
          variant="outline"
          accessibilityLabel={t('maintenance.dismiss')}
          onPress={onDismiss}
        >
          <Text>{t('common.close')}</Text>
        </Button>
      </ScreenFooter>
    </View>
  );
}

/**
 * The active or scheduled maintenance notice. The route is reached once per
 * active window set from `MaintenanceNoticeMount`; dismissing records that set
 * for the account so the same notice does not reopen.
 */
export function MaintenanceNoticeScreen() {
  const trpc = useTRPC();
  const router = useRouter();
  const { userId } = useCurrentUserId();
  const { data, isLoading, isError, refetch } = useQuery(trpc.maintenance.active.queryOptions());

  const handleDismiss = () => {
    if (userId !== undefined && data !== undefined && data.length > 0) {
      const signature = maintenanceWindowSetKey(data);
      void (async () => {
        try {
          await recordMaintenanceDismissed(userId, signature);
        } catch {
          // Best-effort persistence; closing the notice must not depend on storage.
        }
      })();
    }
    router.back();
  };

  return (
    <MaintenanceNoticeView
      windows={data}
      isLoading={isLoading || (data === undefined && !isError)}
      isError={isError}
      onRetry={() => {
        void refetch();
      }}
      onDismiss={handleDismiss}
    />
  );
}
