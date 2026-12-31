import { type TFunction } from 'i18next';
import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import {
  BACKUP_COLLECTION_LABEL_KEYS,
  untrustedBackupText as untrusted,
} from '@/lib/ssh/backup-display';
import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import {
  BACKUP_COLLECTIONS,
  type SshBackup,
  type SshBackupCollection,
} from '@/lib/ssh/backup-payload';
import { forwardRoute } from '@/lib/ssh/forwards';
import { hostTarget } from '@/lib/ssh/host-target';

import { PreviewList } from './preview-list';

/** NativeWind fixes 1rem at 14pt, so Tailwind's `gap-3` is 10.5pt. */
const CARD_ROW_GAP = 10.5;

/** Every field is ready to draw: what comes from the backup went through `untrusted`. */
type AdditionRow = Readonly<{ id: string; title: string; detail: string; note?: string }>;
type AdditionGroup = Readonly<{ label: string; rows: readonly AdditionRow[] }>;

/** What each new row does once it is stored, in the order a connection meets it. */
function additionGroups(t: TFunction, { additions, incoming }: SshBackupPlan): AdditionGroup[] {
  const hostLabels = new Map(incoming.hosts.map(host => [host.id, untrusted(host.label)]));
  const hostLabel = (id: string | null) => (id === null ? undefined : hostLabels.get(id));
  const rowsByCollection = {
    hosts: () =>
      additions.hosts.map(host => {
        const jump = hostLabel(host.jumpHostId);
        return {
          id: host.id,
          title: untrusted(host.label),
          detail: untrusted(hostTarget(host)),
          note: jump === undefined ? undefined : t('ssh.hosts.viaJump', { label: jump }),
        };
      }),
    keys: () =>
      additions.keys.map(key => ({
        id: key.id,
        title: untrusted(key.label),
        detail: untrusted(`${key.algorithm} ${key.fingerprintSha256}`),
      })),
    knownHosts: () =>
      additions.knownHosts.map(host => ({
        id: host.id,
        title: untrusted(host.hostPattern),
        detail: untrusted(`${host.keyAlgorithm} ${host.fingerprintSha256}`),
      })),
    snippets: () =>
      additions.snippets.map(snippet => ({
        id: snippet.id,
        title: untrusted(snippet.label),
        detail: untrusted(snippet.command),
        note: hostLabel(snippet.hostId) ?? t('ssh.snippets.everyHost'),
      })),
    forwards: () =>
      additions.forwards.map((forward: SshBackup['forwards'][number]) => ({
        id: forward.id,
        title: hostLabel(forward.hostId) ?? '',
        detail: untrusted(forwardRoute(forward)),
        note: [
          t(forward.direction === 'local' ? 'ssh.forwards.localLine' : 'ssh.forwards.remoteLine'),
          ...(forward.autoStart ? [t('ssh.forwards.autoStartShort')] : []),
        ].join(' · '),
      })),
  } satisfies Record<SshBackupCollection, () => AdditionRow[]>;
  return BACKUP_COLLECTIONS.map(collection => ({
    label: t(BACKUP_COLLECTION_LABEL_KEYS[collection]),
    rows: rowsByCollection[collection](),
  }));
}

/** One formatted row; unchanged rows skip rendering while another group updates. */
const AdditionRowView = memo(function AdditionRowView({ row }: { row: AdditionRow }) {
  return (
    <View className="gap-1">
      <Text className="text-sm text-foreground">{row.title}</Text>
      <Text variant="mono" className="text-xs text-muted-foreground">
        {row.detail}
      </Text>
      {row.note === undefined ? null : (
        <Text className="text-xs text-muted-foreground">{row.note}</Text>
      )}
    </View>
  );
});

function additionRowKey(row: AdditionRow): string {
  return row.id;
}

const renderAdditionRow = (row: AdditionRow) => <AdditionRowView row={row} />;

/** One group card; its rows stay untouched when the plan and language are unchanged. */
const AdditionGroupCard = memo(function AdditionGroupCard({ group }: { group: AdditionGroup }) {
  return (
    <Card>
      <Text className="font-semibold">{group.label}</Text>
      <PreviewList
        rows={group.rows}
        rowKey={additionRowKey}
        renderRow={renderAdditionRow}
        rowGap={CARD_ROW_GAP}
      />
    </Card>
  );
});

/**
 * Every host, trusted key, command and forward the import adds, named before the
 * person applies it. A backup can come from someone else, and a count does not
 * show where a host connects or what a snippet runs.
 */
export function SshBackupAdditions({ plan }: { plan: SshBackupPlan }) {
  const { t } = useTranslation();
  const groups = useMemo(
    () => additionGroups(t, plan).filter(group => group.rows.length > 0),
    [t, plan]
  );
  return (
    <>
      {groups.map(group => (
        <AdditionGroupCard key={group.label} group={group} />
      ))}
    </>
  );
}
