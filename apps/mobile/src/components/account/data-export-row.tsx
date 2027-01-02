import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { timestampMs } from '@kilocode/app-shared/utils';
import { getUserDataExportDisplayStatus } from '@kilocode/uts-contracts';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Archive } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { formatDate } from '@/lib/format';
import { lookup, parseTimestamp } from '@/lib/utils';
import { i18n } from '@/i18n';

type DataExport = inferRouterOutputs<MobileRouter>['userExports']['list']['exports'][number];

const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

const STATUS_KEYS = {
  queued: 'common.queued',
  processing: 'profile.dataExport.statusProcessing',
  finalizing: 'profile.dataExport.statusFinalizing',
  ready: 'profile.dataExport.statusReady',
  failed: 'common.failed',
  expired: 'profile.dataExport.statusExpired',
} as const satisfies Record<DataExport['status'], string>;

export function ExportRow({
  dataExport,
  requestingCode,
  onRequestCode,
}: Readonly<{
  dataExport: DataExport;
  requestingCode: boolean;
  onRequestCode: () => void;
}>) {
  const { t } = useTranslation();
  // The row reads the clock through state so React Compiler treats it as an
  // input, and re-renders when a ready export crosses its expiry while the
  // list is open and no longer polling.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const currentNowMs = Date.now();
    const expiresAtMs =
      dataExport.status === 'ready' && dataExport.expiresAt !== null
        ? timestampMs(dataExport.expiresAt)
        : null;
    if (expiresAtMs === null) {
      return undefined;
    }
    if (expiresAtMs <= currentNowMs) {
      if (nowMs < expiresAtMs) {
        setNowMs(currentNowMs);
      }
      return undefined;
    }
    const timer = setTimeout(
      () => {
        setNowMs(Date.now());
      },
      Math.min(MAX_TIMEOUT_DELAY_MS, expiresAtMs - currentNowMs)
    );
    return () => {
      clearTimeout(timer);
    };
  }, [dataExport.status, dataExport.expiresAt, nowMs]);
  const displayStatus = getUserDataExportDisplayStatus(dataExport, new Date(nowMs));
  // Only a ready artifact has anything to fetch; the export worker owns every
  // other status and no retry here can move it along.
  const ready = displayStatus === 'ready';
  const statusKey = lookup(STATUS_KEYS, displayStatus) ?? 'common.failed';

  return (
    <ConfigureRow
      icon={Archive}
      title={t('profile.dataExport.requestedOn', {
        date: formatDate(parseTimestamp(dataExport.requestedAt), i18n.language),
      })}
      subtitle={dataExport.failureMessage ?? t(statusKey)}
      subtitleNumberOfLines={2}
      trailing={
        ready ? (
          <Button
            variant="outline"
            size="sm"
            className={STATE_ACTION_CLASS}
            loading={requestingCode}
            disabled={requestingCode}
            accessibilityLabel={t('profile.dataExport.getCodeA11y')}
            onPress={onRequestCode}
          >
            <Text>{t('profile.dataExport.getCode')}</Text>
          </Button>
        ) : null
      }
    />
  );
}
