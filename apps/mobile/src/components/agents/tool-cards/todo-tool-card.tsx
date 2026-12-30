import { View } from 'react-native';
import { ListTodo } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';

import { SelectableText } from '@/components/ui/selectable-text';

import { MonoScrollBlock } from '../mono-scroll-block';
import { buildTodoListModel, type TodoListModel } from '../tool-list-model';
import { ToolCardRow } from './tool-card-row';
import { TodoTaskRows } from './todo-task-rows';
import { ToolErrorText } from './tool-error-text';

/**
 * Sheet body for a todoread/todowrite tool part: one row per task with its
 * state icon (cancelled tasks are muted and struck through), a muted
 * `No tasks.` line for an empty parsed list, the raw-output block fallback
 * when nothing parses, plus the error. Renders only inside the detail sheet —
 * attachments and the pending/running status line live in `ToolPartDetailBody`.
 */
export function TodoToolCardBody({
  part,
  todoModel: providedTodoModel,
}: Readonly<{ part: ToolPart; todoModel?: TodoListModel | null }>) {
  const { t } = useTranslation();
  const output = part.state.status === 'completed' ? part.state.output : undefined;
  const error = part.state.status === 'error' ? part.state.error : undefined;
  const todoModel = providedTodoModel !== undefined ? providedTodoModel : buildTodoListModel(part);

  return (
    <View className="gap-2">
      {todoModel && todoModel.tasks.length > 0 ? (
        <TodoTaskRows key={part.id} tasks={todoModel.tasks} truncated={todoModel.truncated} />
      ) : null}
      {todoModel && todoModel.tasks.length === 0 ? (
        <SelectableText className="text-sm text-muted-foreground">
          {t('agentChat.toolCard.noTasks')}
        </SelectableText>
      ) : null}
      {!todoModel && output ? (
        <MonoScrollBlock content={output} textClassName="text-foreground" />
      ) : null}
      <ToolErrorText error={error} />
    </View>
  );
}

export function TodoToolCard({ part }: Readonly<{ part: ToolPart }>) {
  return <ToolCardRow part={part} icon={ListTodo} />;
}
