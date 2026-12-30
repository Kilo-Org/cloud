import * as Haptics from 'expo-haptics';
import { notificationHaptic } from '@/lib/haptics';
import { AGENTS_SESSIONS_HREF } from '@/lib/agents-sessions-route';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';

import { AgentSessionNavGuardProvider } from '@/components/agents/agent-session-nav-guard-context';
import { SectionHeader } from '@/components/ui/section-header';
import { QueryError } from '@/components/query-error';
import { RenameModal } from '@/components/rename-modal';
import { type HeaderEyebrow, ScreenHeader } from '@/components/screen-header';
import { TodoNotesSection } from '@/components/todos/todo-notes-section';
import { TodoSessionRow } from '@/components/todos/todo-session-row';
import { TodoStartActions } from '@/components/todos/todo-start-actions';
import { eyebrowHeaderProps } from '@/components/ui/eyebrow-placeholder';
import { Circle, CircleCheck } from '@/components/ui/icons';
import { IconButton } from '@/components/ui/icon-button';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { selectableRowA11y } from '@/lib/a11y/selectable-row';
import { useNowTicker } from '@/lib/hooks/use-now-ticker';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { type TodoItemMutations, useTodoItem, useTodoItemMutations } from '@/lib/hooks/use-todos';
import { useDetailScreenBottomPadding } from '@/lib/screen-insets';
import { TODO_TITLE_MAX_LENGTH } from '@/lib/todos/todo-model';
import { selectTodoItemQueryErrorView } from '@/lib/todos/todo-query-error';
import { type TodoItemDetail } from '@/lib/todos/todo-types';

/** One done circle, and it means task completion only. */
function TodoCompletionCircle({
  todo,
  update,
}: Readonly<{ todo: TodoItemDetail; update: TodoItemMutations['update'] }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const done = todo.doneAt !== null;

  return (
    <IconButton
      onPress={() => {
        if (!done) {
          notificationHaptic(Haptics.NotificationFeedbackType.Success);
        }
        update.mutate({ id: todo.id, done: !done });
      }}
      {...selectableRowA11y({ multi: true, selected: done })}
      accessibilityLabel={done ? t('todos.item.markOpen') : t('todos.item.markDone')}
    >
      {done ? (
        <CircleCheck size={24} color={colors.primary} />
      ) : (
        <Circle size={24} color={colors.mutedForeground} />
      )}
    </IconButton>
  );
}

/** Marks a not-done task done once one of its sessions' pull request is verified. */
function TodoDonePrompt({
  todo,
  update,
}: Readonly<{ todo: TodoItemDetail; update: TodoItemMutations['update'] }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const mayBeDone = todo.doneAt === null && todo.sessions.some(session => session.prVerified);
  if (!mayBeDone) {
    return null;
  }
  return (
    <View className="flex-row px-4 pt-2">
      <Pressable
        onPress={() => {
          notificationHaptic(Haptics.NotificationFeedbackType.Success);
          update.mutate({ id: todo.id, done: true });
        }}
        accessibilityRole="button"
        className="flex-row items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 active:opacity-70"
      >
        <CircleCheck size={14} color={colors.primaryForeground} />
        <Text className="text-sm font-medium text-primary-foreground">
          {t('todos.item.markDonePrompt')}
        </Text>
      </Pressable>
    </View>
  );
}

function TodoDetailBody({ todo }: Readonly<{ todo: TodoItemDetail }>) {
  const { t } = useTranslation();
  const bottomClearance = useDetailScreenBottomPadding();
  const { update, unlinkSession, linkSession } = useTodoItemMutations(todo.listId);
  const now = useNowTicker(60_000);
  const [renaming, setRenaming] = useState(false);
  const listLabel = [todo.list.emoji, todo.list.name].filter(Boolean).join(' ');

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={todo.title}
        eyebrow={listLabel}
        titleNumberOfLines={2}
        reserveTitleSpace
        backFallback={AGENTS_SESSIONS_HREF}
        onTitlePress={() => {
          setRenaming(true);
        }}
        onTitlePressAccessibilityHint={t('todos.item.renameTitle')}
        inlineActions={<TodoCompletionCircle todo={todo} update={update} />}
      />
      <KeyboardAvoidingView className="flex-1" behavior="padding">
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: bottomClearance }}
        >
          <TodoDonePrompt todo={todo} update={update} />
          <TodoNotesSection todo={todo} update={update} />
          {/* The notes block above ends flush, so the sessions header owns the
              break between the two sections: its own `py-2` leaves the label the
              same 8 dp of air every other section header has, above and below
              the line. */}
          <SectionHeader label={t('todos.item.sessions')} inset />
          {todo.sessions.length === 0 ? (
            <Text className="px-4 pb-2 text-sm text-ink2">{t('todos.item.noSessions')}</Text>
          ) : (
            todo.sessions.map(session => (
              <TodoSessionRow
                key={session.sessionId}
                todo={todo}
                session={session}
                now={now}
                onUnlink={sessionId => {
                  unlinkSession.mutate({ id: todo.id, sessionId });
                }}
              />
            ))
          )}
          <TodoStartActions
            todo={todo}
            organizationId={todo.list.organizationId}
            linkSession={linkSession}
          />
        </ScrollView>
      </KeyboardAvoidingView>
      {renaming ? (
        <RenameModal
          title={t('todos.item.renameTitle')}
          placeholder={t('todos.item.titleLabel')}
          initialValue={todo.title}
          maxLength={TODO_TITLE_MAX_LENGTH}
          onSave={async name => {
            await update.mutateAsync({ id: todo.id, title: name });
          }}
          onClose={() => {
            setRenaming(false);
          }}
        />
      ) : null}
    </View>
  );
}

/** One to-do: its title over its list, Markdown notes, linked sessions, and the ways to reach or start one. */
export function TodoDetailScreen({ itemId }: Readonly<{ itemId: string }>) {
  const { t } = useTranslation();
  const query = useTodoItem(itemId);
  const todo = query.data;
  const errorView = selectTodoItemQueryErrorView(query.error);

  if (todo) {
    return (
      <AgentSessionNavGuardProvider>
        <TodoDetailBody key={todo.id} todo={todo} />
      </AgentSessionNavGuardProvider>
    );
  }

  // A live read keeps the loaded header's geometry: the only line it cannot
  // name yet is the to-do's list, so the eyebrow line stays reserved with the
  // placeholder bar over it, and the body lands without moving. A read that
  // stopped has no label coming without a retry, so the terminal states wear
  // the plain header — the title and the back control on its first line.
  const eyebrow: HeaderEyebrow = query.isError ? { kind: 'none' } : { kind: 'loading' };
  return (
    <AgentSessionNavGuardProvider>
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('todos.segment.todos')}
          titleNumberOfLines={2}
          reserveTitleSpace
          {...eyebrowHeaderProps(eyebrow)}
          backFallback={AGENTS_SESSIONS_HREF}
        />
        {query.isError ? (
          // The state is the whole body under the header, so it centres in it
          // rather than pinning to its top (the placement rule: centre owns the
          // surface, top only sits under intro text or controls).
          <QueryError
            variant={errorView.variant}
            onRetry={errorView.showRetry ? () => void query.refetch() : undefined}
            isRetrying={query.isFetching}
          />
        ) : (
          <View className="gap-3 px-4 pt-4">
            <Skeleton className="h-7 w-3/4 rounded" />
            <Skeleton className="h-4 w-1/2 rounded" />
          </View>
        )}
      </View>
    </AgentSessionNavGuardProvider>
  );
}
