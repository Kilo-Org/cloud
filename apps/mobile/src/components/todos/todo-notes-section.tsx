import { useEffect, useState } from 'react';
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
  value,
  onChangeText,
  onSave,
}: Readonly<{
  value: string;
  onChangeText: (text: string) => void;
  onSave: () => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  return (
    <View className="gap-1.5">
      <TextInput
        autoFocus
        multiline
        value={value}
        onChangeText={onChangeText}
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
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(todo.notes ?? '');
  const savedNotes = (todo.notes ?? '').trim();
  const hasNotes = savedNotes.length > 0;

  useEffect(() => {
    setDraft(todo.notes ?? '');
  }, [todo.notes]);

  function saveNotes() {
    setEditing(false);
    const notes = draft.trim();
    if (notes === savedNotes) {
      return;
    }
    update.mutate({ id: todo.id, notes: notes.length > 0 ? notes : null });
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
            setDraft(todo.notes ?? '');
            setEditing(true);
          }
        }}
      />
      <View className="px-4">
        {editing ? (
          <TodoNotesEditor value={draft} onChangeText={setDraft} onSave={saveNotes} />
        ) : (
          <TodoNotesBody
            hasNotes={hasNotes}
            notes={todo.notes ?? ''}
            onEdit={() => {
              setDraft(todo.notes ?? '');
              setEditing(true);
            }}
          />
        )}
      </View>
    </View>
  );
}
