import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { BACKUP_COLLECTIONS, type SshBackup } from '@/lib/ssh/backup-payload';
import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import { forwardLabel } from '@/lib/ssh/forwards';
import { hostPatternDisplay } from '@/lib/ssh/known-host-pattern';

const COLLECTION_COPY = {
  hosts: 'ssh.backup.counts.hosts',
  keys: 'ssh.backup.counts.keys',
  knownHosts: 'ssh.knownHosts.title',
  snippets: 'ssh.backup.counts.snippets',
  forwards: 'ssh.forwards.title',
} as const satisfies Record<(typeof BACKUP_COLLECTIONS)[number], string>;

export function SshBackupSummary({ backup }: { backup: SshBackup }) {
  const { t } = useTranslation();
  return (
    <Card>
      <Text className="font-semibold">{t('ssh.backup.previewTitle')}</Text>
      {BACKUP_COLLECTIONS.map(collection => (
        <View key={collection} className="flex-row items-center justify-between gap-4">
          <Text className="flex-1 text-sm text-muted-foreground">
            {t(COLLECTION_COPY[collection])}
          </Text>
          <Text className="text-sm tabular-nums">{backup[collection].length}</Text>
        </View>
      ))}
    </Card>
  );
}

export function SshBackupOutcome({ plan }: { plan: SshBackupPlan }) {
  const { t } = useTranslation();
  let added = 0;
  for (const collection of BACKUP_COLLECTIONS) {
    added += plan.additions[collection].length;
  }
  const outcomes = [
    { label: 'profiles.importConfigAdded', count: added },
    { label: 'ssh.backup.toSkip', count: plan.conflicts.length },
  ];
  const hostLabels = new Map(plan.additions.hosts.map(host => [host.id, host.label]));
  const directionLine = (direction: 'local' | 'remote', autoStart: boolean) => {
    const label = t(direction === 'local' ? 'ssh.forwards.localLine' : 'ssh.forwards.remoteLine');
    return autoStart ? `${label} · ${t('ssh.forwards.autoStartShort')}` : label;
  };
  return (
    <Card>
      <Text className="font-semibold">{t('ssh.backup.outcomeTitle')}</Text>
      {outcomes.map(outcome => (
        <View key={outcome.label} className="flex-row items-center justify-between gap-4">
          <Text className="flex-1 text-sm text-muted-foreground">{t(outcome.label)}</Text>
          <Text className="text-sm tabular-nums">{outcome.count}</Text>
        </View>
      ))}
      {plan.additions.knownHosts.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">{t('ssh.knownHosts.title')}</Text>
          {plan.additions.knownHosts.map(entry => (
            <View key={entry.id} className="gap-0.5">
              <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
                {hostPatternDisplay(entry.hostPattern)}
              </Text>
              <Text variant="mono" className="text-xs text-muted-foreground" numberOfLines={1}>
                {entry.fingerprintSha256}
              </Text>
              <Text className="text-xs text-muted-foreground">{entry.keyAlgorithm}</Text>
            </View>
          ))}
        </View>
      ) : null}
      {plan.additions.forwards.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">{t('ssh.forwards.title')}</Text>
          {plan.additions.forwards.map(forward => (
            <View key={forward.id} className="gap-0.5">
              <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
                {forwardLabel(forward)}
              </Text>
              <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                {hostLabels.get(forward.hostId) ?? forward.hostId} ·{' '}
                {directionLine(forward.direction, forward.autoStart)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {plan.additions.snippets.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">{t('ssh.backup.counts.snippets')}</Text>
          {plan.additions.snippets.map(snippet => (
            <View key={snippet.id} className="gap-0.5">
              <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
                {snippet.label}
              </Text>
              <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                {snippet.hostId === null
                  ? t('ssh.snippets.everyHost')
                  : (hostLabels.get(snippet.hostId) ?? t('ssh.snippets.everyHost'))}
              </Text>
              <Text variant="mono" className="text-xs text-muted-foreground" numberOfLines={2}>
                {snippet.command}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </Card>
  );
}

export function SshBackupConflicts({ plan }: { plan: SshBackupPlan }) {
  const { t } = useTranslation();
  return (
    <View className="gap-4">
      <View className="gap-2">
        <Text className="font-medium">{t('ssh.backup.mergeStrategy')}</Text>
        <Text className="text-sm text-muted-foreground">{t('ssh.backup.mergeDescription')}</Text>
      </View>
      {plan.conflicts.length > 0 ? (
        <Card>
          <Text className="font-semibold">{t('ssh.backup.conflicts')}</Text>
          {BACKUP_COLLECTIONS.map(collection => {
            const conflicts = plan.conflicts.filter(conflict => conflict.collection === collection);
            if (conflicts.length === 0) {
              return null;
            }
            return (
              <View key={collection} className="gap-2">
                <Text className="text-xs text-muted-foreground">
                  {t(COLLECTION_COPY[collection])}
                </Text>
                {conflicts.map((conflict, index) => (
                  <Text key={`${collection}-${index}`} className="text-sm" numberOfLines={2}>
                    {conflict.label}
                  </Text>
                ))}
              </View>
            );
          })}
        </Card>
      ) : null}
    </View>
  );
}
