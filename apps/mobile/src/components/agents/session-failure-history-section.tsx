/* eslint-disable max-lines -- The failure-history section keeps the four states, the row renderers, and the fenced diagnostics export together. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import {
  isTerminalCloudAgentAccessError,
  readCloudAgentErrorFields,
} from '@kilocode/app-shared/cloud-agent-error';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { AlertCircle, AlertTriangle } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { formatDate } from '@/lib/format';
import { useTRPC } from '@/lib/trpc';
import { parseTimestamp } from '@/lib/utils';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type FailureHistory = RouterOutputs['cloudAgentNextFailures']['getSessionFailureHistory'];
type FailureRun = FailureHistory['runs'][number];
type SetupFailure = NonNullable<FailureHistory['setupFailure']>;

type DiagnosticsExportFormat = 'json' | 'csv';

type SessionFailureHistorySectionViewProps = Readonly<{
  history: FailureHistory | undefined;
  isError: boolean;
  exportingFormat: DiagnosticsExportFormat | null;
  onRetry: () => void;
  onExport: (format: DiagnosticsExportFormat) => void;
}>;

const DIAGNOSTIC_STATUS_KEYS = {
  present: 'sessionFailureHistory.diagnosticStatus.present',
  expired: 'sessionFailureHistory.diagnosticStatus.expired',
  missing: 'sessionFailureHistory.diagnosticStatus.missing',
} as const satisfies Record<FailureRun['diagnosticStatus'], string>;

/** One process-wide counter, so two attempts in the same millisecond differ. */
let exportAttemptCounter = 0;

function uniqueCacheFilename(
  cloudAgentSessionId: string,
  filename: string,
  getSafeCacheFilename: (input: { id: string; filename: string }) => string
): string {
  exportAttemptCounter += 1;
  const token = `${exportAttemptCounter.toString(36)}${Date.now().toString(36)}`;
  const safe = getSafeCacheFilename({ id: cloudAgentSessionId, filename });
  const extensionStart = safe.lastIndexOf('.');
  if (extensionStart <= 0 || extensionStart === safe.length - 1) {
    return `${safe}-${token}`;
  }
  return `${safe.slice(0, extensionStart)}-${token}${safe.slice(extensionStart)}`;
}

function deleteQuietly(file: { delete: () => void }): void {
  try {
    file.delete();
  } catch {
    // The upload failure already owns the outcome; a missing temp file is fine.
  }
}

function shouldRetryFailureQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 2 || isTerminalCloudAgentAccessError(error)) {
    return false;
  }
  const status = readCloudAgentErrorFields(error).httpStatus;
  return status === undefined || status >= 500;
}

function timestampLabel(value: string | null, locale: string): string | null {
  if (value === null) {
    return null;
  }
  const date = parseTimestamp(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return formatDate(date, locale, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function FailureEntryRow({
  testID,
  title,
  occurredAt,
  diagnostic,
  diagnosticStatus,
  locale,
}: Readonly<{
  testID: string;
  title: string;
  occurredAt: string | null;
  diagnostic: string | null;
  diagnosticStatus: FailureRun['diagnosticStatus'];
  locale: string;
}>) {
  const { t } = useTranslation();
  const time = timestampLabel(occurredAt, locale);
  return (
    <RowFrame testID={testID} icon={AlertTriangle}>
      <Text className="text-sm font-medium text-foreground">{title}</Text>
      {diagnostic === null ? null : (
        <Text variant="mono" className="mt-0.5 text-xs text-muted-foreground">
          {diagnostic}
        </Text>
      )}
      <View className="mt-1 flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
        {time === null ? null : (
          <Text variant="caption" testID={`${testID}-timestamp`}>
            {time}
          </Text>
        )}
        <Text variant="caption" testID={`${testID}-diagnostic-status`}>
          {t(DIAGNOSTIC_STATUS_KEYS[diagnosticStatus])}
        </Text>
      </View>
    </RowFrame>
  );
}

function KvRowSkeleton() {
  return (
    <View className="min-h-12 flex-row items-center justify-between gap-3 px-4 py-3">
      <Skeleton className="h-4 w-24 bg-muted-soft" />
      <Skeleton className="h-4 w-8 bg-muted-soft" />
    </View>
  );
}

function LoadingState() {
  const { t } = useTranslation();
  return (
    <Section label={t('sessionFailureHistory.title')}>
      <View className="gap-3" testID="session-failure-history-loading">
        <RowGroup>
          <KvRowSkeleton />
          <KvRowSkeleton />
        </RowGroup>
        <RowGroup>
          <RowSkeleton tile lines={3} rowFrame />
          <RowSkeleton tile lines={2} rowFrame />
        </RowGroup>
        <Card>
          <Skeleton className="h-4 w-full bg-muted-soft" />
          <View className="flex-row gap-2">
            <Skeleton className="h-9 flex-1 bg-muted-soft" />
            <Skeleton className="h-9 flex-1 bg-muted-soft" />
          </View>
          <Skeleton className="h-4 w-4/5 bg-muted-soft" />
        </Card>
      </View>
    </Section>
  );
}

function ErrorState({ onRetry }: Readonly<{ onRetry: () => void }>) {
  const { t } = useTranslation();
  return (
    <Section label={t('sessionFailureHistory.title')}>
      <View testID="session-failure-history-error">
        <EmptyState
          placement="top"
          align="start"
          icon={AlertTriangle}
          title={t('sessionFailureHistory.loadFailedTitle')}
          description={t('sessionFailureHistory.loadFailedDescription')}
          action={
            <StateAction
              label={t('common.retry')}
              icon={AlertCircle}
              onPress={onRetry}
              emphasis="quiet"
              testID="session-failure-history-retry"
            />
          }
        />
      </View>
    </Section>
  );
}

function EmptyHistoryState() {
  const { t } = useTranslation();
  return (
    <Section label={t('sessionFailureHistory.title')}>
      <View testID="session-failure-history-empty">
        <EmptyState
          placement="top"
          align="start"
          icon={AlertCircle}
          title={t('sessionFailureHistory.emptyTitle')}
          description={t('sessionFailureHistory.emptyDescription')}
        />
      </View>
    </Section>
  );
}

/**
 * The session failure history block for fixed history and export state. The
 * connected section owns the query and the native share hand-off; the fixture
 * renders this view with fixed answers for each state.
 */
export function SessionFailureHistorySectionView({
  history,
  isError,
  exportingFormat,
  onRetry,
  onExport,
}: SessionFailureHistorySectionViewProps) {
  const { t, i18n } = useTranslation();

  if (isError && history === undefined) {
    return <ErrorState onRetry={onRetry} />;
  }
  if (history === undefined) {
    return <LoadingState />;
  }

  const failedRuns = history.runs.filter(run => run.status === 'failed');
  const completedCount = history.runs.filter(run => run.status === 'completed').length;
  const hasFailures = history.setupFailure !== null || failedRuns.length > 0;

  if (!hasFailures) {
    return <EmptyHistoryState />;
  }

  const setupFailure: SetupFailure | null = history.setupFailure;

  return (
    <Section label={t('sessionFailureHistory.title')}>
      <RowGroup>
        <KvRow
          label={t('sessionFailureHistory.failedCount')}
          value={String(failedRuns.length)}
          valueFace="numeric"
          testID="session-failure-history-failed-count"
        />
        <KvRow
          label={t('sessionFailureHistory.completedCount')}
          value={String(completedCount)}
          valueFace="numeric"
          testID="session-failure-history-completed-count"
        />
      </RowGroup>

      <RowGroup>
        {setupFailure === null ? null : (
          <FailureEntryRow
            testID="session-failure-history-setup"
            title={setupFailure.userVisibleError ?? t('sessionFailureHistory.setupFailed')}
            occurredAt={setupFailure.occurredAt}
            diagnostic={setupFailure.diagnostic}
            diagnosticStatus={setupFailure.diagnosticStatus}
            locale={i18n.language}
          />
        )}
        {failedRuns.map(run => (
          <FailureEntryRow
            key={run.messageId}
            testID={`session-failure-history-run-${run.messageId}`}
            title={run.userVisibleError ?? t('sessionFailureHistory.messageFailed')}
            occurredAt={run.terminalAt}
            diagnostic={run.diagnostic}
            diagnosticStatus={run.diagnosticStatus}
            locale={i18n.language}
          />
        ))}
      </RowGroup>

      <Card>
        <Text variant="caption">{t('sessionFailureHistory.diagnosticsNote')}</Text>
        <View className="flex-row gap-2">
          <Button
            size="sm"
            variant="outline"
            loading={exportingFormat === 'json'}
            disabled={exportingFormat !== null}
            onPress={() => {
              onExport('json');
            }}
            testID="session-failure-history-export-json"
          >
            <Text>{t('sessionFailureHistory.exportJson')}</Text>
          </Button>
          <Button
            size="sm"
            variant="outline"
            loading={exportingFormat === 'csv'}
            disabled={exportingFormat !== null}
            onPress={() => {
              onExport('csv');
            }}
            testID="session-failure-history-export-csv"
          >
            <Text>{t('sessionFailureHistory.exportCsv')}</Text>
          </Button>
        </View>
        <Text variant="caption">
          {t('sessionFailureHistory.retentionNote', {
            historyRunLimit: history.retention.historyRunLimit,
            runWindowDays: history.retention.runWindowDays,
            diagnosticDays: history.retention.diagnosticDays,
          })}
        </Text>
      </Card>
    </Section>
  );
}

type SessionFailureHistorySectionProps = Readonly<{
  cloudAgentSessionId: string | null;
  visible: boolean;
}>;

/**
 * Reads the session's failure history while the context sheet is visible and
 * exports diagnostics to a cache file shared through the system sheet.
 */
export function SessionFailureHistorySection({
  cloudAgentSessionId,
  visible,
}: SessionFailureHistorySectionProps) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [exportingFormat, setExportingFormat] = useState<DiagnosticsExportFormat | null>(null);
  const exportingRef = useRef<DiagnosticsExportFormat | null>(null);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const query = useQuery({
    ...trpc.cloudAgentNextFailures.getSessionFailureHistory.queryOptions(
      { cloudAgentSessionId: cloudAgentSessionId ?? '' },
      {
        enabled: visible && cloudAgentSessionId !== null,
        staleTime: 30_000,
        retry: shouldRetryFailureQuery,
      }
    ),
  });

  const handleExport = async (format: DiagnosticsExportFormat): Promise<void> => {
    if (cloudAgentSessionId === null || exportingRef.current !== null) {
      return;
    }
    const epoch = currentAuthEpoch();
    const isCurrent = (): boolean => isCurrentAuthEpoch(epoch) && !isSignOutActive();
    const isMounted = (): boolean => mountedRef.current;
    if (!isCurrent() || !isMounted()) {
      return;
    }
    exportingRef.current = format;
    setExportingFormat(format);
    let tempFile:
      | { uri: string; write: (content: string) => Promise<void>; delete: () => void }
      | undefined = undefined;
    try {
      const file = await queryClient.fetchQuery(
        trpc.cloudAgentNextFailures.exportSessionDiagnostics.queryOptions({
          cloudAgentSessionId,
          format,
        })
      );
      if (!isCurrent() || !isMounted()) {
        return;
      }
      const [{ File, Paths }, { getSafeCacheFilename, shareLocalFile }, { registerTempFile }] =
        await Promise.all([
          import('expo-file-system'),
          import('@/lib/share-remote-file'),
          import('@/lib/temp-file-registry'),
        ]);
      if (!isCurrent() || !isMounted()) {
        return;
      }
      tempFile = new File(
        Paths.cache,
        uniqueCacheFilename(cloudAgentSessionId, file.fileName, getSafeCacheFilename)
      );
      await tempFile.write(file.content);
      if (!isCurrent() || !isMounted()) {
        deleteQuietly(tempFile);
        tempFile = undefined;
        return;
      }
      const outcome = await shareLocalFile(tempFile.uri, {
        mimeType: file.contentType,
      });
      if (outcome === 'cancelled') {
        deleteQuietly(tempFile);
        tempFile = undefined;
        return;
      }
      registerTempFile(tempFile.uri);
      tempFile = undefined;
    } catch {
      if (tempFile !== undefined) {
        deleteQuietly(tempFile);
      }
      if (isCurrent() && isMounted()) {
        toast.error(t('sessionFailureHistory.exportFailed'));
      }
    } finally {
      exportingRef.current = null;
      if (isMounted()) {
        setExportingFormat(null);
      }
    }
  };

  if (cloudAgentSessionId === null || !visible) {
    return null;
  }

  return (
    <SessionFailureHistorySectionView
      history={query.data}
      isError={query.isError && query.data === undefined}
      exportingFormat={exportingFormat}
      onRetry={() => {
        void query.refetch();
      }}
      onExport={format => {
        void handleExport(format);
      }}
    />
  );
}
