import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';

import { formatGitUrlProject } from '@kilocode/app-shared/git-url-project';

import { namedSessionTitle } from '@/components/agents/session-detail-rename-state';
import { QueryError } from '@/components/query-error';
import { SheetTitleRow } from '@/components/sheet-title-row';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useDetailScreenBottomPadding } from '@/lib/screen-insets';
import { type TodoItem, type TodoList } from '@/lib/todos/todo-types';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

import { TODO_SHEET_STATE_BODY_CLASS } from './todo-sheet-body';

type TodoLinkSessionSheetProps = {
  visible: boolean;
  todo: Pick<TodoItem, 'id' | 'sessions'>;
  list: Pick<TodoList, 'organizationId' | 'gitUrl'>;
  onLink: (sessionId: string) => void;
  onClose: () => void;
};

/**
 * Sheet for picking the session to link to a to-do. Candidates come from the
 * narrow `todos.items.sessionCandidates` query, already scoped to the list's
 * repository and excluding sessions linked in storage.
 */
export function TodoLinkSessionSheet({
  visible,
  todo,
  list,
  onLink,
  onClose,
}: Readonly<TodoLinkSessionSheetProps>) {
  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      // The body scrolls, so the native sheet's drag would dismiss it on a
      // scroll and the iOS backdrop tap is gone with it; the title row's close
      // control and Android Back are this sheet's exits.
      dismissGestures={false}
      snapPoints={['70%']}
    >
      <TodoLinkSessionSheetContent todo={todo} list={list} onLink={onLink} onClose={onClose} />
    </Sheet>
  );
}

/** The sheet body: mounted only while the Sheet owns a presentation. */
function TodoLinkSessionSheetContent({
  todo,
  list,
  onLink,
  onClose,
}: Readonly<Omit<TodoLinkSessionSheetProps, 'visible'>>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const bottomClearance = useDetailScreenBottomPadding();
  const sessions = useQuery(
    trpc.todos.items.sessionCandidates.queryOptions(
      { id: todo.id },
      { staleTime: 30_000, refetchOnWindowFocus: false }
    )
  );

  const candidates = useMemo(() => {
    // The server excludes stored links; this hides a just-linked session while
    // the optimistic todo update is ahead of the cached candidate list.
    const linkedSessionIds = new Set(todo.sessions.map(session => session.sessionId));
    return (sessions.data ?? []).filter(session => !linkedSessionIds.has(session.sessionId));
  }, [sessions.data, todo.sessions]);

  let body: ReactNode = null;
  if (sessions.isPending) {
    body = (
      <View className={cn('items-center', TODO_SHEET_STATE_BODY_CLASS)}>
        <ActivityIndicator />
      </View>
    );
  } else if (sessions.isError) {
    body = (
      <QueryError
        placement="static"
        inset="gutter"
        onRetry={() => void sessions.refetch()}
        isRetrying={sessions.isFetching}
      />
    );
  } else if (candidates.length === 0) {
    body = (
      <Text
        className={cn(TODO_SHEET_STATE_BODY_CLASS, 'text-center text-sm text-muted-foreground')}
      >
        {list.gitUrl
          ? t('todos.linkSession.emptyInRepository', { repository: list.gitUrl })
          : t('todos.linkSession.empty')}
      </Text>
    );
  } else {
    body = candidates.map(session => {
      const title =
        namedSessionTitle(session.title, session.sessionId) ?? t('agents.sessionRow.untitled');
      return (
        <Pressable
          key={session.sessionId}
          onPress={() => {
            onLink(session.sessionId);
          }}
          accessibilityRole="button"
          accessibilityLabel={title}
          className="min-h-14 justify-center gap-0.5 border-b-[0.5px] border-hair-soft px-4 py-3 active:opacity-70"
        >
          <Text className="text-base text-foreground" numberOfLines={1}>
            {title}
          </Text>
          {session.gitUrl ? (
            <Text className="text-xs text-muted-foreground" numberOfLines={1}>
              {formatGitUrlProject(session.gitUrl)}
            </Text>
          ) : null}
        </Pressable>
      );
    });
  }

  return (
    // The title row takes the under-handle padding itself.
    <View className="flex-1">
      <SheetTitleRow title={t('todos.linkSession.title')} onClose={onClose} />
      <ScrollView nestedScrollEnabled contentContainerStyle={{ paddingBottom: bottomClearance }}>
        {body}
      </ScrollView>
    </View>
  );
}
