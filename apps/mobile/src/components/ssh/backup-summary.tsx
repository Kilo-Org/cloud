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

/** Most rows the import preview renders from each collection. */
export const SSH_BACKUP_PREVIEW_LIMIT = 20;
const PREVIEW_TEXT_LIMIT = 160;
const PREVIEW_HOST_LIMIT = 80;

/** Clips a single preview value while the import itself keeps the full value. */
function clipPreview(value: string, limit = PREVIEW_TEXT_LIMIT): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

function previewHostTarget(host: SshBackup['hosts'][number]): string {
  return hostTarget({
    username: clipPreview(host.username, PREVIEW_HOST_LIMIT),
    hostname: clipPreview(host.hostname, PREVIEW_HOST_LIMIT),
    port: host.port,
  });
}

function previewForwardMapping(forward: SshBackup['forwards'][number]): string {
  return `${clipPreview(forward.bindHost, PREVIEW_HOST_LIMIT)}:${forward.bindPort} → ${clipPreview(forward.destinationHost, PREVIEW_HOST_LIMIT)}:${forward.destinationPort}`;
}

function CollectionHeading({
  label,
  shown,
  total,
}: Readonly<{ label: string; shown: number; total: number }>) {
  return (
    <View className="flex-row items-center justify-between gap-2">
      <Text className="text-xs text-muted-foreground">{label}</Text>
      {shown < total ? (
        <Text className="text-xs tabular-nums text-muted-foreground">{`${shown}/${total}`}</Text>
      ) : null}
    </View>
  );
}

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
  const hosts = additions.hosts.slice(0, SSH_BACKUP_PREVIEW_LIMIT);
  const keys = additions.keys.slice(0, SSH_BACKUP_PREVIEW_LIMIT);
  const knownHosts = additions.knownHosts.slice(0, SSH_BACKUP_PREVIEW_LIMIT);
  const forwards = additions.forwards.slice(0, SSH_BACKUP_PREVIEW_LIMIT);
  const snippets = additions.snippets.slice(0, SSH_BACKUP_PREVIEW_LIMIT);
  const referencedHostIds = new Set<string>();
  for (const host of hosts) {
    if (host.jumpHostId !== null) {
      referencedHostIds.add(host.jumpHostId);
    }
  }
  for (const forward of forwards) {
    referencedHostIds.add(forward.hostId);
  }
  for (const snippet of snippets) {
    if (snippet.hostId !== null) {
      referencedHostIds.add(snippet.hostId);
    }
  }
  const hostLabels = new Map<string, string>();
  for (const host of plan.incoming.hosts) {
    if (referencedHostIds.has(host.id)) {
      hostLabels.set(host.id, clipPreview(host.label));
    }
  }

  return (
    <Card>
      <Text className="font-semibold">{t('ssh.backup.previewTitle')}</Text>
      {additions.hosts.length > 0 ? (
        <View className="gap-2">
          <CollectionHeading
            label={t(COLLECTION_COPY.hosts)}
            shown={hosts.length}
            total={additions.hosts.length}
          />
          {hosts.map(host => (
            <View key={host.id} className="gap-0.5">
              <Text className="text-sm font-medium">{clipPreview(host.label)}</Text>
              <Text variant="mono" className="text-xs text-muted-foreground">
                {previewHostTarget(host)}
              </Text>
              {host.jumpHostId === null ? null : (
                <Text className="text-xs text-muted-foreground">
                  {t('ssh.hosts.viaJump', {
                    label: hostLabels.get(host.jumpHostId) ?? clipPreview(host.jumpHostId),
                  })}
                </Text>
              )}
            </View>
          ))}
        </View>
      ) : null}
      {additions.keys.length > 0 ? (
        <View className="gap-2">
          <CollectionHeading
            label={t(COLLECTION_COPY.keys)}
            shown={keys.length}
            total={additions.keys.length}
          />
          {keys.map(key => (
            <View key={key.id} className="gap-0.5">
              <Text className="text-sm font-medium">{clipPreview(key.label)}</Text>
              <Text className="text-xs text-muted-foreground">{clipPreview(key.algorithm)}</Text>
              <Text variant="mono" className="text-xs text-muted-foreground">
                {`${t('ssh.keys.fingerprint')} ${clipPreview(key.fingerprintSha256)}`}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {additions.knownHosts.length > 0 ? (
        <View className="gap-2">
          <CollectionHeading
            label={t(COLLECTION_COPY.knownHosts)}
            shown={knownHosts.length}
            total={additions.knownHosts.length}
          />
          {knownHosts.map(knownHost => (
            <View key={knownHost.id} className="gap-0.5">
              <Text className="text-sm font-medium">{clipPreview(knownHost.hostPattern)}</Text>
              <Text className="text-xs text-muted-foreground">
                {clipPreview(knownHost.keyAlgorithm)}
              </Text>
              <Text variant="mono" className="text-xs text-muted-foreground">
                {clipPreview(knownHost.fingerprintSha256)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {additions.forwards.length > 0 ? (
        <View className="gap-2">
          <CollectionHeading
            label={t(COLLECTION_COPY.forwards)}
            shown={forwards.length}
            total={additions.forwards.length}
          />
          {forwards.map(forward => (
            <View key={forward.id} className="gap-0.5">
              <Text className="text-sm font-medium">
                {hostLabels.get(forward.hostId) ?? clipPreview(forward.hostId)}
              </Text>
              {forward.label === null ? null : (
                <Text className="text-xs text-muted-foreground">{clipPreview(forward.label)}</Text>
              )}
              <Text className="text-xs text-muted-foreground">
                {t(FORWARD_DIRECTION_COPY[forward.direction])}
                {forward.autoStart ? ` · ${t('ssh.forwards.autoStartShort')}` : ''}
              </Text>
              <Text variant="mono" className="text-xs text-muted-foreground">
                {previewForwardMapping(forward)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {additions.snippets.length > 0 ? (
        <View className="gap-2">
          <CollectionHeading
            label={t(COLLECTION_COPY.snippets)}
            shown={snippets.length}
            total={additions.snippets.length}
          />
          {snippets.map(snippet => (
            <View key={snippet.id} className="gap-0.5">
              <Text className="text-sm font-medium">{clipPreview(snippet.label)}</Text>
              {snippet.hostId === null ? null : (
                <Text className="text-xs text-muted-foreground">
                  {`${t('ssh.snippets.host')}: ${hostLabels.get(snippet.hostId) ?? clipPreview(snippet.hostId)}`}
                </Text>
              )}
              <Text variant="mono" className="text-xs text-muted-foreground" numberOfLines={3}>
                {clipPreview(snippet.command)}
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
            const preview: SshBackupPlan['conflicts'] = [];
            let total = 0;
            for (const conflict of plan.conflicts) {
              if (conflict.collection === collection) {
                total += 1;
                if (preview.length < SSH_BACKUP_PREVIEW_LIMIT) {
                  preview.push(conflict);
                }
              }
            }
            if (total === 0) {
              return null;
            }
            return (
              <View key={collection} className="gap-2">
                <CollectionHeading
                  label={t(COLLECTION_COPY[collection])}
                  shown={preview.length}
                  total={total}
                />
                {preview.map((conflict, index) => (
                  <Text key={`${collection}-${index}`} className="text-sm" numberOfLines={2}>
                    {clipPreview(conflict.label)}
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
