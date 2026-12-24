import { displaySafeText } from '@kilocode/app-shared/display-text';
import { type TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import { type SshBackup } from '@/lib/ssh/backup-payload';
import { forwardRoute } from '@/lib/ssh/forwards';
import { hostTarget } from '@/lib/ssh/host-target';

type AdditionRow = Readonly<{ id: string; title: string; detail: string; note?: string }>;
type AdditionGroup = Readonly<{ label: string; rows: readonly AdditionRow[] }>;

/** What each new row does once it is stored, in the order a connection meets it. */
function additionGroups(t: TFunction, { additions, incoming }: SshBackupPlan): AdditionGroup[] {
  const hostLabels = new Map(incoming.hosts.map(host => [host.id, host.label]));
  const hostLabel = (id: string | null) => (id === null ? undefined : hostLabels.get(id));
  return [
    {
      label: t('ssh.backup.counts.hosts'),
      rows: additions.hosts.map(host => {
        const jump = hostLabel(host.jumpHostId);
        return {
          id: host.id,
          title: host.label,
          detail: hostTarget(host),
          note: jump === undefined ? undefined : t('ssh.hosts.viaJump', { label: jump }),
        };
      }),
    },
    {
      label: t('ssh.knownHosts.title'),
      rows: additions.knownHosts.map(host => ({
        id: host.id,
        title: host.hostPattern,
        detail: `${host.keyAlgorithm} ${host.fingerprintSha256}`,
      })),
    },
    {
      label: t('ssh.backup.counts.snippets'),
      rows: additions.snippets.map(snippet => ({
        id: snippet.id,
        title: snippet.label,
        detail: snippet.command,
        note: hostLabel(snippet.hostId) ?? t('ssh.snippets.everyHost'),
      })),
    },
    {
      label: t('ssh.forwards.title'),
      rows: additions.forwards.map((forward: SshBackup['forwards'][number]) => ({
        id: forward.id,
        title: hostLabel(forward.hostId) ?? '',
        detail: forwardRoute(forward),
        note: [
          t(
            forward.direction === 'local' ? 'ssh.forwards.localLine' : 'ssh.forwards.remoteLine'
          ),
          ...(forward.autoStart ? [t('ssh.forwards.autoStartShort')] : []),
        ].join(' · '),
      })),
    },
  ];
}

/**
 * Every host, trusted key, command and forward the import adds, named before the
 * person applies it. A backup can come from someone else, and a count does not
 * show where a host connects or what a snippet runs.
 */
export function SshBackupAdditions({ plan }: { plan: SshBackupPlan }) {
  const { t } = useTranslation();
  return (
    <>
      {additionGroups(t, plan)
        .filter(group => group.rows.length > 0)
        .map(group => (
          <Card key={group.label}>
            <Text className="font-semibold">{group.label}</Text>
            {group.rows.map(row => (
              <View key={row.id} className="gap-1">
                <Text className="text-sm text-foreground">
                  {isolateLtrBidiText(displaySafeText(row.title))}
                </Text>
                <Text variant="mono" className="text-xs text-muted-foreground">
                  {isolateLtrBidiText(displaySafeText(row.detail))}
                </Text>
                {row.note === undefined ? null : (
                  <Text className="text-xs text-muted-foreground">{row.note}</Text>
                )}
              </View>
            ))}
          </Card>
        ))}
    </>
  );
}
