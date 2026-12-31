import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { getUserDataExportDisplayStatus } from '@kilocode/uts-contracts';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Archive } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { formatDate } from '@/lib/format';
import { useNowTicker } from '@/lib/hooks/use-now-ticker';
import { parseTimestamp } from '@/lib/utils';
import { i18n } from '@/i18n';

type DataExport = inferRouterOutputs<MobileRouter>['userExports']['list']['exports'][number];

const STATUS_KEYS = {
  queued: 'common.queued',
  processing: 'profile.dataExport.statusProcessing',
  finalizing: 'profile.dataExport.statusFinalizing',
  ready: 'profile.dataExport.statusReady',
  failed: 'common.failed',
  expired: 'profile.dataExport.statusExpired',
} as const satisfies Record<DataExport['status'], string>;

// `finalizing` is an internal lifecycle step between processing and ready, so
// the row presents it with the processing copy while the stored-status table
// above stays exhaustive over the server contract.
const DISPLAY_STATUS_KEYS = {
  ...STATUS_KEYS,
  finalizing: STATUS_KEYS.processing,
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
  // Pass a ticker-derived clock: React Compiler memoizes render expressions
  // against `dataExport`, so an untracked `Date.now()` would leave a ready
  // export showing as downloadable after its expiry boundary.
  const now = useNowTicker(10_000);
  const displayStatus = getUserDataExportDisplayStatus(dataExport, new Date(now));
  const statusKey =
    displayStatus === 'expired' ? STATUS_KEYS.expired : DISPLAY_STATUS_KEYS[dataExport.status];
  // Only a ready artifact has anything to fetch; the export worker owns every
  // other status and no retry here can move it along.
  const ready = displayStatus === 'ready';

  return (
    <ConfigureRow
      icon={Archive}
      title={t('profile.dataExport.requestedOn', {
        date: formatDate(parseTimestamp(dataExport.requestedAt), i18n.language),
      })}
      subtitle={dataExport.failureMessage ?? i18n.t(statusKey)}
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
