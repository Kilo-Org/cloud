import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { BACKUP_COLLECTIONS, type SshBackup } from '@/lib/ssh/backup-payload';
import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import { hostTarget } from '@/lib/ssh/host-target';

const COLLECTION_COPY = {
  hosts: 'ssh.backup.counts.hosts',
  keys: 'ssh.backup.counts.keys',
  knownHosts: 'ssh.knownHosts.title',
  snippets: 'ssh.backup.counts.snippets',
  forwards: 'ssh.forwards.title',
} as const;

const FORWARD_DIRECTION_COPY = {
  local: 'ssh.forwards.localLine',
  remote: 'ssh.forwards.remoteLine',
} as const;

export function SshBackupAdditions({ plan }: { plan: SshBackupPlan }) {
  const { t } = useTranslation();
  const { additions } = plan;
  let total = 0;
  for (const collection of BACKUP_COLLECTIONS) {
    total += additions[collection].length;
  }
  if (total === 0) {
    return null;
  }
  const hostLabels = new Map(plan.incoming.hosts.map(host => [host.id, host.label]));

  return (
    <Card>
      <Text className="font-semibold">{t('ssh.backup.previewTitle')}</Text>
      {additions.hosts.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">{t(COLLECTION_COPY.hosts)}</Text>
          {additions.hosts.map(host => (
            <View key={host.id} className="gap-0.5">
              <Text className="text-sm font-medium">{host.label}</Text>
              <Text variant="mono" className="text-xs text-muted-foreground">
                {hostTarget(host)}
              </Text>
              {host.jumpHostId === null ? null : (
                <Text className="text-xs text-muted-foreground">
                  {t('ssh.hosts.viaJump', {
                    label: hostLabels.get(host.jumpHostId) ?? host.jumpHostId,
                  })}
                </Text>
              )}
            </View>
          ))}
        </View>
      ) : null}
      {additions.keys.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">{t(COLLECTION_COPY.keys)}</Text>
          {additions.keys.map(key => (
            <View key={key.id} className="gap-0.5">
              <Text className="text-sm font-medium">{key.label}</Text>
              <Text className="text-xs text-muted-foreground">{key.algorithm}</Text>
              <Text variant="mono" className="text-xs text-muted-foreground">
                {`${t('ssh.keys.fingerprint')} ${key.fingerprintSha256}`}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {additions.knownHosts.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">{t(COLLECTION_COPY.knownHosts)}</Text>
          {additions.knownHosts.map(knownHost => (
            <View key={knownHost.id} className="gap-0.5">
              <Text className="text-sm font-medium">{knownHost.hostPattern}</Text>
              <Text className="text-xs text-muted-foreground">{knownHost.keyAlgorithm}</Text>
              <Text variant="mono" className="text-xs text-muted-foreground">
                {knownHost.fingerprintSha256}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {additions.forwards.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">{t(COLLECTION_COPY.forwards)}</Text>
          {additions.forwards.map(forward => (
            <View key={forward.id} className="gap-0.5">
              <Text className="text-sm font-medium">
                {hostLabels.get(forward.hostId) ?? forward.hostId}
              </Text>
              {forward.label === null ? null : (
                <Text className="text-xs text-muted-foreground">{forward.label}</Text>
              )}
              <Text className="text-xs text-muted-foreground">
                {t(FORWARD_DIRECTION_COPY[forward.direction])}
                {forward.autoStart ? ` · ${t('ssh.forwards.autoStartShort')}` : ''}
              </Text>
              <Text variant="mono" className="text-xs text-muted-foreground">
                {`${forward.bindHost}:${forward.bindPort} → ${forward.destinationHost}:${forward.destinationPort}`}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {additions.snippets.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">{t(COLLECTION_COPY.snippets)}</Text>
          {additions.snippets.map(snippet => (
            <View key={snippet.id} className="gap-0.5">
              <Text className="text-sm font-medium">{snippet.label}</Text>
              {snippet.hostId === null ? null : (
                <Text className="text-xs text-muted-foreground">
                  {`${t('ssh.snippets.host')}: ${hostLabels.get(snippet.hostId) ?? snippet.hostId}`}
                </Text>
              )}
              <Text variant="mono" className="text-xs text-muted-foreground">
                {snippet.command}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </Card>
  );
}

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
