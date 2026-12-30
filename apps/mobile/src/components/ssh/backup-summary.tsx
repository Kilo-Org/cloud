import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { untrustedBackupText as untrusted } from '@/lib/ssh/backup-display';
import { BACKUP_COLLECTIONS, type SshBackup } from '@/lib/ssh/backup-payload';
import { type SshBackupPlan } from '@/lib/ssh/backup-merge';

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
  return (
    <Card>
      <Text className="font-semibold">{t('ssh.backup.outcomeTitle')}</Text>
      {outcomes.map(outcome => (
        <View key={outcome.label} className="flex-row items-center justify-between gap-4">
          <Text className="flex-1 text-sm text-muted-foreground">{t(outcome.label)}</Text>
          <Text className="text-sm tabular-nums">{outcome.count}</Text>
        </View>
      ))}
    </Card>
  );
}

export const MAX_VISIBLE_CONFLICTS_PER_COLLECTION = 20;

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
                <View className="flex-row items-center justify-between gap-4">
                  <Text className="text-xs text-muted-foreground">
                    {t(COLLECTION_COPY[collection])}
                  </Text>
                  <Text className="text-xs tabular-nums text-muted-foreground">
                    {conflicts.length}
                  </Text>
                </View>
                {conflicts.slice(0, MAX_VISIBLE_CONFLICTS_PER_COLLECTION).map((conflict, index) => (
                  <Text key={`${collection}-${index}`} className="text-sm" numberOfLines={2}>
                    {untrusted(conflict.label)}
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
