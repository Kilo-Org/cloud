import { type TFunction } from 'i18next';
import { memo, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { untrustedBackupText as untrusted } from '@/lib/ssh/backup-display';
import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import { BACKUP_COLLECTIONS, type SshBackup } from '@/lib/ssh/backup-payload';
import { forwardLabel } from '@/lib/ssh/forwards';
import { hostPatternDisplay } from '@/lib/ssh/known-host-pattern';

import { PreviewList } from './preview-list';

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

const KnownHostPreviewRow = memo(function KnownHostPreviewRow({
  entry,
}: {
  entry: SshBackupPlan['additions']['knownHosts'][number];
}) {
  return (
    <View className="gap-0.5">
      <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
        {untrusted(hostPatternDisplay(entry.hostPattern))}
      </Text>
      <Text variant="mono" className="text-xs text-muted-foreground" numberOfLines={1}>
        {untrusted(entry.fingerprintSha256)}
      </Text>
      <Text className="text-xs text-muted-foreground">{untrusted(entry.keyAlgorithm)}</Text>
    </View>
  );
});

const ForwardPreviewRow = memo(function ForwardPreviewRow({
  forward,
  hostLabel,
  t,
}: {
  forward: SshBackupPlan['additions']['forwards'][number];
  hostLabel: string;
  t: TFunction;
}) {
  const direction = t(
    forward.direction === 'local' ? 'ssh.forwards.localLine' : 'ssh.forwards.remoteLine'
  );
  const directionLine = forward.autoStart
    ? `${direction} · ${t('ssh.forwards.autoStartShort')}`
    : direction;
  return (
    <View className="gap-0.5">
      <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
        {untrusted(forwardLabel(forward))}
      </Text>
      <Text className="text-xs text-muted-foreground" numberOfLines={1}>
        {untrusted(hostLabel)} · {directionLine}
      </Text>
    </View>
  );
});

const SnippetPreviewRow = memo(function SnippetPreviewRow({
  snippet,
  hostLabel,
  t,
}: {
  snippet: SshBackupPlan['additions']['snippets'][number];
  hostLabel: string | undefined;
  t: TFunction;
}) {
  return (
    <View className="gap-0.5">
      <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
        {untrusted(snippet.label)}
      </Text>
      <Text className="text-xs text-muted-foreground" numberOfLines={1}>
        {snippet.hostId === null || hostLabel === undefined
          ? t('ssh.snippets.everyHost')
          : untrusted(hostLabel)}
      </Text>
      <Text variant="mono" className="text-xs text-muted-foreground" numberOfLines={2}>
        {untrusted(snippet.command)}
      </Text>
    </View>
  );
});

function knownHostPreviewKey(entry: SshBackupPlan['additions']['knownHosts'][number]): string {
  return entry.id;
}

function forwardPreviewKey(forward: SshBackupPlan['additions']['forwards'][number]): string {
  return forward.id;
}

function snippetPreviewKey(snippet: SshBackupPlan['additions']['snippets'][number]): string {
  return snippet.id;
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
  const hostLabels = useMemo(
    () => new Map(plan.additions.hosts.map(host => [host.id, host.label])),
    [plan.additions.hosts]
  );
  const renderKnownHost = useCallback(
    (entry: SshBackupPlan['additions']['knownHosts'][number]) => (
      <KnownHostPreviewRow entry={entry} />
    ),
    []
  );
  const renderForward = useCallback(
    (forward: SshBackupPlan['additions']['forwards'][number]) => (
      <ForwardPreviewRow
        forward={forward}
        hostLabel={hostLabels.get(forward.hostId) ?? forward.hostId}
        t={t}
      />
    ),
    [hostLabels, t]
  );
  const renderSnippet = useCallback(
    (snippet: SshBackupPlan['additions']['snippets'][number]) => (
      <SnippetPreviewRow
        snippet={snippet}
        hostLabel={snippet.hostId === null ? undefined : hostLabels.get(snippet.hostId)}
        t={t}
      />
    ),
    [hostLabels, t]
  );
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
          <PreviewList
            rows={plan.additions.knownHosts}
            rowKey={knownHostPreviewKey}
            renderRow={renderKnownHost}
            rowGap={8}
          />
        </View>
      ) : null}
      {plan.additions.forwards.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">{t('ssh.forwards.title')}</Text>
          <PreviewList
            rows={plan.additions.forwards}
            rowKey={forwardPreviewKey}
            renderRow={renderForward}
            rowGap={8}
          />
        </View>
      ) : null}
      {plan.additions.snippets.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">{t('ssh.backup.counts.snippets')}</Text>
          <PreviewList
            rows={plan.additions.snippets}
            rowKey={snippetPreviewKey}
            renderRow={renderSnippet}
            rowGap={8}
          />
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
