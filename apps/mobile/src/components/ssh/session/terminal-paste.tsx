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

type TerminalPaste = Readonly<{
  /** Pastes the clipboard, asking first when it holds non-printable or multi-line input. */
  pasteFromClipboard: () => Promise<void>;
  /** The confirm sheet, for the screen to render beside the terminal. */
  sheet: ReactNode;
}>;

function requiresPasteConfirmation(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    // eslint-disable-next-line unicorn/prefer-code-point -- Scan UTF-16 code units so surrogates stay above the control ranges.
    const code = text.charCodeAt(index);
    if ((code <= 31 && code !== 9) || (code >= 127 && code <= 159)) {
      return true;
    }
  }
  return false;
}

/**
 * The paste behaviour shared by the SSH and sandbox terminals, for both the
 * paste key and native paste actions: a single printable line goes straight
 * into the shell, while anything that could carry control input (several
 * lines, command-active controls, DEL, or C1 controls) asks first.
 */
export function useTerminalPaste(terminalRef: RefObject<TerminalViewHandle | null>): TerminalPaste {
  const { t } = useTranslation();
  const [pending, setPending] = useState<string | null>(null);

  const pasteFromClipboard = useCallback(async () => {
    const text = await Clipboard.getStringAsync().catch(() => '');
    if (text.length === 0) {
      return;
    }
    if (requiresPasteConfirmation(text)) {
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
