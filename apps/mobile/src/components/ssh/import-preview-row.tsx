import { type TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ChoiceRow } from '@/components/ui/choice-row';
import { Text } from '@/components/ui/text';
import { joinAccessibleName } from '@/lib/a11y/accessible-name';
import { type SshConfigHostDraft, type SshConfigWarning } from '@/lib/ssh/config-import';
import { hostTarget } from '@/lib/ssh/host-target';
import { type SshConfigForwardDraft } from '@/lib/ssh/ssh-config-forward';

/** What the preview says about one warning it found in a host's block. */
function warningMessage(t: TFunction, warning: SshConfigWarning): string {
  if (warning.kind === 'jumpHostMissing') {
    return t('ssh.import.warnJumpMissing', { target: warning.target });
  }
  if (warning.kind === 'jumpHostCycle') {
    return t('ssh.import.warnJumpCycle', { target: warning.target });
  }
  if (warning.kind === 'jumpHostMultiHop') {
    return t('ssh.import.warnJumpMultiHop');
  }
  if (warning.kind === 'forwardUnsupported') {
    return t('ssh.import.warnForward');
  }
  return t('ssh.import.warnNeedsKey');
}

/** What the preview says about one forward rule it will import. */
function forwardMessage(t: TFunction, forward: SshConfigForwardDraft): string {
  return `${t(
    forward.direction === 'local' ? 'ssh.forwards.localLine' : 'ssh.forwards.remoteLine'
  )} ${forward.bindHost}:${forward.bindPort} → ${forward.destinationHost}:${forward.destinationPort}`;
}

type ImportPreviewRowProps = Readonly<{
  draft: SshConfigHostDraft;
  checked: boolean;
  onToggle: () => void;
}>;

/** One host the import will create: what it is, and what needs attention. */
export function ImportPreviewRow({ draft, checked, onToggle }: ImportPreviewRowProps) {
  const { t } = useTranslation();
  const target = hostTarget(draft);
  const needsKey = draft.warnings.some(warning => warning.kind === 'needsKey');
  const jumpMessage =
    draft.jumpTarget === null ? null : t('ssh.hosts.viaJump', { label: draft.jumpTarget });
  const forwardLines = draft.forwards.map(forward => ({
    forward,
    message: forwardMessage(t, forward),
  }));
  const warningLines = draft.warnings.map(warning => ({
    warning,
    message: warningMessage(t, warning),
  }));
  const accessibleName = joinAccessibleName([
    draft.alias,
    target,
    needsKey ? t('ssh.import.needsKey') : null,
    jumpMessage,
    ...forwardLines.map(line => line.message),
    ...warningLines.map(line => line.message),
  ]);

  return (
    <View className="gap-1">
      <ChoiceRow
        multi
        selected={checked}
        onPress={onToggle}
        accessibleName={accessibleName}
        className="items-start"
      >
        <View className="min-w-0 flex-1 gap-1 pe-3">
          <View className="flex-row items-center gap-2">
            <Text className="shrink text-sm font-medium text-foreground" numberOfLines={1}>
              {draft.alias}
            </Text>
            {needsKey ? (
              // The pill's own text keeps the row's line height: the eyebrow
              // role's 22dp line would stretch the pill past the alias beside it.
              <View className="rounded-full bg-warn px-2 py-0.5">
                <Text className="text-xs font-medium text-warn-foreground" numberOfLines={1}>
                  {t('ssh.import.needsKey')}
                </Text>
              </View>
            ) : null}
          </View>
          <Text variant="mono" className="text-xs text-muted-foreground" numberOfLines={1}>
            {target}
          </Text>
          {jumpMessage === null ? null : (
            <Text className="text-xs text-muted-foreground">{jumpMessage}</Text>
          )}
          {forwardLines.map(({ forward, message }, index) => (
            <Text
              key={`${forward.direction}-${forward.bindHost}-${String(forward.bindPort)}-${String(index)}`}
              variant="mono"
              className="text-xs text-muted-foreground"
            >
              {message}
            </Text>
          ))}
          {warningLines.map(({ warning, message }, index) => (
            <Text
              key={`${warning.kind}-${String(index)}`}
              className="text-xs text-muted-foreground"
            >
              {message}
            </Text>
          ))}
        </View>
      </ChoiceRow>
    </View>
  );
}
