import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { useAgentSessionNavigator } from '@/components/agents/use-agent-session-navigator';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { useStartTodo } from '@/components/todos/use-start-todo';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { DirectionalArrowRight } from '@/components/ui/directional-icons';
import { IconTile } from '@/components/ui/icon-tile';
import { ListTodo, Play } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { ICON_TARGET_BOX_CLASS } from '@/lib/a11y/tap-target';
import { NEUTRAL_TINT } from '@/lib/agent-color';
import { type TodoList, type TodoUpNextItem } from '@/lib/todos/todo-types';
import { useTodoLists, useUpNextTodos } from '@/lib/hooks/use-todos';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { todoItemPath } from '@/lib/todos/todo-routes';
import { cn } from '@/lib/utils';

const LIST_DEFAULT_KEYS = ['organizationId', 'gitUrl', 'mode', 'model', 'variant'] as const;
type JoinedListDefaults = Pick<
  TodoList,
  'organizationId' | 'gitUrl' | 'mode' | 'model' | 'variant'
>;
/** A row as returned by an older server, before the joined list defaults existed. */
type TodoUpNextRow = Omit<TodoUpNextItem, keyof JoinedListDefaults> & Partial<JoinedListDefaults>;

/** Whether an Up Next row carries the joined list defaults, including present nulls. */
function hasJoinedListDefaults(item: TodoUpNextRow): item is TodoUpNextRow & JoinedListDefaults {
  return LIST_DEFAULT_KEYS.every(key => key in item);
}

/** Open points at the newest linked session once one has run; Start leads otherwise. */
function UpNextGlyph({ hasSession, color }: Readonly<{ hasSession: boolean; color: string }>) {
  return hasSession ? (
    <DirectionalArrowRight size={16} color={color} />
  ) : (
    <Play size={16} color={color} />
  );
}

/**
 * Home's next three open to-dos: the newest linked session for one that ran,
 * Start for one that has not. Hidden while there are none.
 */
export function UpNextSection({
  organizationId,
  enabled,
}: Readonly<{ organizationId: string | null; enabled: boolean }>) {
  const { t } = useTranslation();
  const router = useRouter();
  const colors = useThemeColors();
  const upNext = useUpNextTodos(organizationId, enabled);
  const items: TodoUpNextRow[] = upNext.data ?? [];
  const needsLists = items.some(item => !hasJoinedListDefaults(item));
  const lists = useTodoLists(organizationId, enabled && needsLists);
  const { review, startNow, isStarting } = useStartTodo();
  const navigateToSession = useAgentSessionNavigator();

  if (items.length === 0) {
    return null;
  }
  return (
    <Section label={t('todos.upNext')}>
      <RowGroup leadingTile>
        {items.map(item => {
          const list = hasJoinedListDefaults(item)
            ? item
            : lists.data?.find(candidate => candidate.id === item.listId);
          const newestSession = item.sessions[0] ?? null;
          const canPress = !isStarting(item.id) && (newestSession !== null || list !== undefined);
          const actionLabel = newestSession
            ? t('notifications.action.openSession')
            : t('agentChat.newSession.startSession');
          const actionHint = newestSession
            ? t('todos.item.startNewSessionHint')
            : t('todos.item.startNowHint');
          return (
            <View key={item.id} className="min-h-14 flex-row items-center gap-3 px-4">
              <Pressable
                onPress={() => {
                  router.push(todoItemPath(item.id));
                }}
                accessibilityRole="button"
                accessibilityLabel={item.title}
                className="min-w-0 flex-1 flex-row items-center gap-3 py-2 active:opacity-70"
              >
                <IconTile
                  tint={NEUTRAL_TINT}
                  icon={item.listEmoji ? undefined : ListTodo}
                  content={
                    item.listEmoji ? <Text className="text-base">{item.listEmoji}</Text> : undefined
                  }
                />
                <View className="min-w-0 flex-1">
                  <Text className="text-base text-foreground" numberOfLines={1}>
                    {item.title}
                  </Text>
                  <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                    {item.listName}
                  </Text>
                </View>
              </Pressable>
              <Pressable
                disabled={!canPress}
                onPress={() => {
                  if (newestSession) {
                    navigateToSession(newestSession.sessionId, organizationId);
                    return;
                  }
                  if (list) {
                    review(item, list);
                  }
                }}
                onLongPress={() => {
                  if (list) {
                    void startNow(item, list);
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel={actionLabel}
                accessibilityHint={actionHint}
                accessibilityActions={[
                  { name: 'longpress', label: t('todos.item.startNewSession') },
                ]}
                onAccessibilityAction={event => {
                  if (event.nativeEvent.actionName === 'longpress' && list) {
                    void startNow(item, list);
                  }
                }}
                accessibilityState={{ disabled: !canPress }}
                className={cn(ICON_TARGET_BOX_CLASS, 'active:opacity-70')}
              >
                {/* The visible circle keeps its 35pt size inside the frame:
                  DESIGN.md keeps the target, not the visual, at 44pt. */}
                <View className="size-10 items-center justify-center rounded-full bg-background">
                  {isStarting(item.id) ? (
                    <ActivityIndicator color={colors.foreground} />
                  ) : (
                    <UpNextGlyph hasSession={newestSession !== null} color={colors.foreground} />
                  )}
                </View>
              </Pressable>
            </View>
          );
        })}
      </RowGroup>
    </Section>
  );
}
