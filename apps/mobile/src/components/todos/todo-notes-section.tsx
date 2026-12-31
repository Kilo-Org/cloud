import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, TextInput, View } from 'react-native';

import { MarkdownText } from '@/components/agents/markdown-text';
import { SectionHeader } from '@/components/ui/section-header';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { type TodoItemMutations } from '@/lib/hooks/use-todos';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { TODO_NOTES_MAX_LENGTH } from '@/lib/todos/todo-model';
import { type TodoItemDetail } from '@/lib/todos/todo-types';
import { cn } from '@/lib/utils';

/** The editor: the purpose prompt as placeholder, Markdown support as optional help beside it. */
function TodoNotesEditor({
  notesRef,
  onSave,
}: Readonly<{
  notesRef: { current: string };
  onSave: () => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  return (
    <View className="gap-1.5">
      <TextInput
        autoFocus
        multiline
        defaultValue={notesRef.current}
        onChangeText={text => {
          notesRef.current = text;
        }}
        onEndEditing={onSave}
        maxLength={TODO_NOTES_MAX_LENGTH}
        accessibilityLabel={t('todos.item.notes')}
        placeholder={t('todos.item.notesPrompt')}
        placeholderTextColor={colors.mutedForeground}
        className="min-h-32 rounded-md border border-input bg-background py-2 text-base text-foreground"
      />
      <Text className="text-xs text-ink2">{t('todos.item.markdownSupported')}</Text>
    </View>
  );
}

/** The rest view: rendered notes, or a purpose-focused prompt when there are none. */
function TodoNotesBody({
  hasNotes,
  notes,
  onEdit,
}: Readonly<{ hasNotes: boolean; notes: string; onEdit: () => void }>) {
  const { t } = useTranslation();
  if (hasNotes) {
    // The saved notes stay plain markdown, one accessible text node per
    // heading, paragraph, list item and table cell. A Pressable around the
    // whole body merged them into a single unnamed button, so a screen reader
    // could not read the note at all; editing is the section header's action.
    return <MarkdownText value={notes} />;
  }
  return (
    <Pressable
      onPress={onEdit}
      accessibilityRole="button"
      className={cn(ROW_TARGET_CLASS, 'justify-center py-1 active:opacity-70')}
    >
      <Text className="text-sm text-ink2">{t('todos.item.notesPrompt')}</Text>
    </Pressable>
  );
}

/** The Markdown notes under the task title: purpose-focused when empty, Edit when present. */
export function TodoNotesSection({
  todo,
  update,
}: Readonly<{ todo: TodoItemDetail; update: TodoItemMutations['update'] }>) {
  const { t } = useTranslation();
  const notes = todo.notes ?? '';
  const notesRef = useRef(notes);
  const seededKeyRef = useRef(`${todo.id}\u0000${notes}`);
  const [editing, setEditing] = useState(false);
  const savedNotes = notes.trim();
  const hasNotes = savedNotes.length > 0;
  const editorKey = `${todo.id}\u0000${notes}`;

  // Re-seed the uncontrolled editor during render when the saved notes or the
  // item change, before TextInput mounts with its defaultValue. iOS drops
  // keystrokes and breaks IME composition when state drives `value`.
  if (seededKeyRef.current !== editorKey) {
    seededKeyRef.current = editorKey;
    notesRef.current = notes;
  }

  function saveNotes() {
    setEditing(false);
    const trimmed = notesRef.current.trim();
    if (trimmed === savedNotes) {
      return;
    }
    update.mutate({ id: todo.id, notes: trimmed.length > 0 ? trimmed : null });
  }

  let actionLabel = t('todos.item.addNotes');
  if (editing) {
    actionLabel = t('common.done');
  } else if (hasNotes) {
    actionLabel = t('chat.messageActions.edit');
  }

  return (
    <View>
      <SectionHeader
        label={t('todos.item.notes')}
        inset
        actionLabel={actionLabel}
        onActionPress={() => {
          if (editing) {
            saveNotes();
          } else {
            notesRef.current = notes;
            setEditing(true);
          }
        }}
      />
      <View className="px-4">
        {editing ? (
          <TodoNotesEditor key={editorKey} notesRef={notesRef} onSave={saveNotes} />
        ) : (
          <TodoNotesBody
            hasNotes={hasNotes}
            notes={notes}
            onEdit={() => {
              notesRef.current = notes;
              setEditing(true);
            }}
          />
        )}
      </View>
    </View>
  );
}
