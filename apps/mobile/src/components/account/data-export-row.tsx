import {
  getUserDataExportDisplayStatus,
  type UserDataExportDisplayStatus,
} from '@kilocode/uts-contracts';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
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
  ready: 'profile.dataExport.statusReady',
  failed: 'common.failed',
  expired: 'profile.dataExport.statusExpired',
} as const satisfies Record<UserDataExportDisplayStatus, string>;

const FINALIZING_STATUS_KEY = 'profile.dataExport.statusFinalizing';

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
  // Read the clock through a tracked ticker so a ready export flips to
  // expired while its row stays mounted, and the memoized render re-evaluates
  // against the current instant instead of a stale `Date.now()`.
  const now = useNowTicker(10_000);
  const displayStatus = getUserDataExportDisplayStatus(dataExport, new Date(now));
  // Only a ready artifact has anything to fetch; expired exports keep their
  // stored ready status until cleanup runs but are not downloadable.
  const ready = displayStatus === 'ready';

  return (
    <ConfigureRow
      icon={Archive}
      title={t('profile.dataExport.requestedOn', {
        date: formatDate(parseTimestamp(dataExport.requestedAt), i18n.language),
      })}
      subtitle={
        dataExport.failureMessage ??
        i18n.t(
          dataExport.status === 'finalizing' ? FINALIZING_STATUS_KEY : STATUS_KEYS[displayStatus]
        )
      }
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
