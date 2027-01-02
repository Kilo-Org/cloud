import { type TerminalViewHandle } from '../../../../modules/kilo-ssh/src';
import * as Clipboard from 'expo-clipboard';
import { type ReactNode, type RefObject, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { pasteToShell } from '@/components/ssh/session/terminal-input';
import { Button } from '@/components/ui/button';
import { SheetHeader } from '@/components/sheet-header';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';

/**
 * Text with line breaks, controls, or format/bidi characters needs confirmation.
 * Tab is preserved by both native paste paths, so a single-line tab input goes straight through.
 */
const HAS_LINE_BREAK_OR_CONTROL = /[\r\n\u2028\u2029]|(?!\t)\p{Cc}|\p{Cf}/u;

type TerminalPaste = Readonly<{
  /** Pastes the clipboard, asking first when it holds several lines or control characters. */
  pasteFromClipboard: () => Promise<void>;
  /** The confirm sheet, for the screen to render beside the terminal. */
  sheet: ReactNode;
}>;

/**
 * The paste behaviour shared by the SSH and sandbox terminals, for both the
 * paste key and native paste actions: plain single-line text goes straight
 * into the shell, while line breaks, controls, or format/bidi characters ask
 * first because such a paste can send several commands or alter terminal input.
 */
export function useTerminalPaste(terminalRef: RefObject<TerminalViewHandle | null>): TerminalPaste {
  const { t } = useTranslation();
  const [pending, setPending] = useState<string | null>(null);

  const pasteFromClipboard = useCallback(async () => {
    const text = await Clipboard.getStringAsync().catch(() => '');
    if (text.length === 0) {
      return;
    }
    if (HAS_LINE_BREAK_OR_CONTROL.test(text)) {
      setPending(text);
      return;
    }
    await pasteToShell(terminalRef.current, text);
  }, [terminalRef]);

  const sheet = (
    <Sheet
      visible={pending !== null}
      onClose={() => {
        setPending(null);
      }}
    >
      <SheetHeader
        title={t('ssh.session.pasteTitle')}
        variant="close"
        onDone={() => {
          setPending(null);
        }}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <View className="gap-4 px-4 pb-4">
        <Text className="text-sm text-muted-foreground">{t('ssh.session.pasteMultiLine')}</Text>
        <View className="flex-row gap-2">
          <Button
            variant="outline"
            className="flex-1"
            onPress={() => {
              setPending(null);
            }}
          >
            <Text>{t('common.cancel')}</Text>
          </Button>
          <Button
            className="flex-1"
            onPress={() => {
              const text = pending;
              setPending(null);
              if (text !== null) {
                void pasteToShell(terminalRef.current, text);
              }
            }}
          >
            <Text>{t('ssh.session.paste')}</Text>
          </Button>
        </View>
      </View>
    </Sheet>
  );

  return { pasteFromClipboard, sheet };
}
