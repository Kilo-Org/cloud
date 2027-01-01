import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';

import { displaySafeText } from '@kilocode/app-shared/display-text';

import { Button } from '@/components/ui/button';
import { Settings2 } from '@/components/ui/icons';
import { SheetHeader } from '@/components/sheet-header';
import { Sheet } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS, STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { type SshSnippet } from '@/lib/ssh/snippets';
import { useSshSnippets } from '@/lib/ssh/use-ssh';

/** The tallest the list may grow before it scrolls: six rows and their gaps. */
const LIST_MAX_HEIGHT_CLASS = 'max-h-102';
const SKELETON_ROWS = [0, 1, 2];
/** Commands with line breaks, controls, or format/bidi characters need confirmation. */
const HAS_LINE_BREAK_OR_CONTROL = /[\r\n\u2028\u2029\p{Cc}\p{Cf}]/u;

type SnippetsSheetProps = Readonly<{
  visible: boolean;
  /** The host whose own snippets join the global ones; null on a sandbox terminal. */
  hostId: string | null;
  onSelect: (snippet: SshSnippet) => void;
  onManage: () => void;
  onClose: () => void;
}>;

/**
 * The key bar's snippets, as a list to send from: the global ones and the ones
 * this host carries, in the store's order. The list is bounded and scrolls, so
 * a long store cannot push the manage row off the sheet.
 */
export function SnippetsSheet({
  visible,
  hostId,
  onSelect,
  onManage,
  onClose,
}: SnippetsSheetProps) {
  const [pending, setPending] = useState<SshSnippet | null>(null);

  useEffect(() => {
    if (!visible) {
      setPending(null);
    }
  }, [visible]);

  return (
    <Sheet
      visible={visible}
      onClose={() => {
        setPending(null);
        onClose();
      }}
    >
      <SnippetsSheetBody
        hostId={hostId}
        pending={pending}
        onPendingChange={setPending}
        onSelect={onSelect}
        onManage={onManage}
        onClose={() => {
          setPending(null);
          onClose();
        }}
      />
    </Sheet>
  );
}

function SnippetsSheetBody({
  hostId,
  pending,
  onPendingChange,
  onSelect,
  onManage,
  onClose,
}: Omit<SnippetsSheetProps, 'visible'> &
  Readonly<{
    pending: SshSnippet | null;
    onPendingChange: (snippet: SshSnippet | null) => void;
  }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const snippets = useSshSnippets();
  const offered = (snippets.data ?? []).filter(
    snippet => snippet.hostId === null || snippet.hostId === hostId
  );

  function renderBody() {
    if (pending !== null) {
      return (
        <View className="gap-4">
          <View className="rounded-md bg-muted p-2">
            <ScrollView showsVerticalScrollIndicator={false} className={LIST_MAX_HEIGHT_CLASS}>
              <Text variant="mono" className="text-xs text-foreground">
                {isolateLtrBidiText(displaySafeText(pending.command))}
              </Text>
            </ScrollView>
          </View>
          <View className="flex-row gap-2">
            <Button
              variant="outline"
              className="flex-1"
              onPress={() => {
                onPendingChange(null);
              }}
            >
              <Text>{t('common.cancel')}</Text>
            </Button>
            <Button
              className="flex-1"
              onPress={() => {
                const snippet = pending;
                onPendingChange(null);
                onSelect(snippet);
              }}
            >
              <Text>{t('common.continue')}</Text>
            </Button>
          </View>
        </View>
      );
    }
    if (snippets.isPending) {
      return (
        <View className="gap-1 px-2">
          {SKELETON_ROWS.map(row => (
            <Skeleton key={row} className="h-14 rounded-md" />
          ))}
        </View>
      );
    }
    if (snippets.isError) {
      return (
        <Text className="px-2 py-6 text-center text-sm text-muted-foreground">
          {t('ssh.storage.unavailableMessage')}
        </Text>
      );
    }
    if (offered.length === 0) {
      return (
        <View className="items-center gap-3 px-4 py-6">
          <Text className="text-center text-base font-semibold text-foreground">
            {t('ssh.snippets.emptyTitle')}
          </Text>
          <Text className="text-center text-sm text-muted-foreground">
            {t('ssh.snippets.emptyDescription')}
          </Text>
          <Button className={STATE_ACTION_CLASS} onPress={onManage}>
            <Text>{t('ssh.snippets.add')}</Text>
          </Button>
        </View>
      );
    }
    return (
      <ScrollView
        showsVerticalScrollIndicator={false}
        className={LIST_MAX_HEIGHT_CLASS}
        contentContainerClassName="gap-1"
      >
        {offered.map(snippet => {
          const safeCommand = isolateLtrBidiText(displaySafeText(snippet.command));
          const safeLabel = isolateLtrBidiText(displaySafeText(snippet.label));
          return (
            <Pressable
              key={snippet.id}
              onPress={() => {
                if (HAS_LINE_BREAK_OR_CONTROL.test(snippet.command)) {
                  onPendingChange(snippet);
                  return;
                }
                onSelect(snippet);
              }}
              accessibilityRole="button"
              accessibilityLabel={t('ssh.snippets.send', {
                label: displaySafeText(snippet.label),
              })}
              accessibilityHint={safeCommand}
              className="min-h-14 justify-center gap-0.5 rounded-md px-2 py-2 active:opacity-70"
            >
              <Text className="text-sm font-medium text-foreground">{safeLabel}</Text>
              <Text variant="mono" className="text-xs text-muted-foreground">
                {safeCommand}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    );
  }

  return (
    <>
      <SheetHeader
        title={t('ssh.snippets.title')}
        variant="close"
        onDone={onClose}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <View className="gap-3 px-3 pb-4">
        {renderBody()}
        {pending === null ? (
          <Pressable
            onPress={onManage}
            accessibilityRole="button"
            accessibilityLabel={t('ssh.snippets.manage')}
            className={`${ROW_TARGET_CLASS} flex-row items-center gap-2 rounded-md px-2 active:opacity-70`}
          >
            <Settings2 size={16} color={colors.foreground} />
            <Text className="text-sm text-foreground">{t('ssh.snippets.manage')}</Text>
          </Pressable>
        ) : null}
      </View>
    </>
  );
}
