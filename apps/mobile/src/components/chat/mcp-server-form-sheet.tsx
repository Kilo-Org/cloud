import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { SheetHeader } from '@/components/sheet-header';
import { useSheetDismissGuard } from '@/components/ui/use-sheet-dismiss-guard';
import { type RemoteMcpServerDraft, type StoredRemoteMcpServer } from '@/lib/chat/remote-mcp-store';

import { RemoteMcpServerForm } from './remote-mcp-server-form';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

/**
 * The add-or-edit server form, as a sheet over the chat-tools sheet.
 *
 * It is the sheet's own nested view rather than a screen: the header closes it
 * without writing, and the form's Save is the only commit. Its own file keeps
 * the chat-tools sheet to the list it draws and the form to its fields.
 */

/** Which form the nested sheet is showing. */
export type McpServerFormTarget =
  | { readonly kind: 'add' }
  | { readonly kind: 'edit'; readonly server: StoredRemoteMcpServer };

type McpServerFormSheetProps = {
  readonly target: McpServerFormTarget;
  /** A write is in flight, so the form's Save shows it is working. */
  readonly saving: boolean;
  readonly onSubmit: (draft: RemoteMcpServerDraft) => void;
  readonly onClose: () => void;
};

export function McpServerFormSheet({
  target,
  saving,
  onSubmit,
  onClose,
}: Readonly<McpServerFormSheetProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const dirtyRef = useRef(false);
  const { requestClose, requestDismiss, dialog } = useSheetDismissGuard({
    isDirty: () => dirtyRef.current,
    onDiscard: onClose,
  });

  return (
    <SessionPageSheet visible onClose={onClose} onRequestDismiss={requestDismiss}>
      <SheetHeader
        title={t(
          target.kind === 'edit' ? 'modelChat.mcp.editServerTitle' : 'modelChat.mcp.addServerTitle'
        )}
        // The form's own Save is the only commit; the header closes the sheet
        // without writing, so it is a Close and not a second Done.
        doneLabel={t('common.close')}
        onDone={requestClose}
        topInset="ios-page-sheet"
      />
      {/* The form's fields live in a scroll view with the keyboard insets
          adjusted, so a focused field is never under the keyboard and the Save
          stays reachable on a small screen. */}
      <ScrollView
        className="flex-1"
        contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <RemoteMcpServerForm
          server={target.kind === 'edit' ? target.server : undefined}
          onSave={onSubmit}
          saving={saving}
          onDirtyChange={dirty => {
            dirtyRef.current = dirty;
          }}
        />
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
      {dialog}
    </SessionPageSheet>
  );
}
