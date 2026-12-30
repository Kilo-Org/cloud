import { displaySafeText } from '@kilocode/app-shared/display-text';
import { type TFunction } from 'i18next';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ChoiceRow } from '@/components/ui/choice-row';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import { type SshConfigHostDraft, type SshConfigWarning } from '@/lib/ssh/config-import';
import { forwardRoute } from '@/lib/ssh/forwards';
import { hostTarget } from '@/lib/ssh/host-target';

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

type ImportPreviewRowProps = Readonly<{
  draft: SshConfigHostDraft;
  checked: boolean;
  onToggle: (alias: string) => void;
}>;

/** One host the import will create: what it is, and what needs attention. */
export const ImportPreviewRow = memo(function ImportPreviewRow({
  draft,
  checked,
  onToggle,
}: ImportPreviewRowProps) {
  const { t } = useTranslation();
  const target = hostTarget(draft);
  const needsKey = draft.warnings.some(warning => warning.kind === 'needsKey');

  return (
    <View className="gap-1">
      <ChoiceRow
        multi
        selected={checked}
        onPress={() => {
          onToggle(draft.alias);
        }}
        accessibleName={target}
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
          {draft.jumpTarget === null ? null : (
            <Text variant="mono" className="text-xs text-muted-foreground" numberOfLines={1}>
              {t('ssh.hosts.viaJump', {
                label: isolateLtrBidiText(displaySafeText(draft.jumpTarget)),
              })}
            </Text>
          )}
          {draft.forwards.map((forward, index) => (
            <Text
              key={`${forward.direction}-${String(index)}`}
              variant="mono"
              className="text-xs text-muted-foreground"
            >
              {t(
                forward.direction === 'local' ? 'ssh.forwards.localLine' : 'ssh.forwards.remoteLine'
              )}{' '}
              {isolateLtrBidiText(displaySafeText(forwardRoute(forward)))}
            </Text>
          ))}
          {draft.warnings.map((warning, index) => (
            <Text
              key={`${warning.kind}-${String(index)}`}
              className="text-xs text-muted-foreground"
            >
              {warningMessage(t, warning)}
            </Text>
          ))}
        </View>
      </ChoiceRow>
    </View>
  );
});
