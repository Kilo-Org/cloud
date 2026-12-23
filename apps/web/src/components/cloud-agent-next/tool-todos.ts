import { SESSION_LIVE_TODO_STATUSES } from '@kilocode/session-ingest-contracts';
import * as z from 'zod';

const todoSchema = z.object({
  content: z.string(),
  status: z.enum(SESSION_LIVE_TODO_STATUSES),
  priority: z.enum(['high', 'medium', 'low']).optional().catch(undefined),
  changed: z.boolean().optional().catch(undefined),
});

const todoListSchema = z.array(z.unknown()).transform(items =>
  items.flatMap(item => {
    const parsed = todoSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  })
);

const todoViewSchema = z.object({
  mode: z.enum(['full', 'compact']).catch('full'),
  todos: todoListSchema,
  hiddenBefore: z.number().int().nonnegative().catch(0),
  hiddenAfter: z.number().int().nonnegative().catch(0),
});

type Todo = z.infer<typeof todoListSchema>[number];
type TodoView = z.infer<typeof todoViewSchema>;

const parsedTodoLists = new WeakMap<object, Todo[]>();
const completedCounts = new WeakMap<object, number>();
const parsedViews = new WeakMap<object, TodoView | undefined>();

function parseTodos(source: unknown): Todo[] {
  if (typeof source !== 'object' || source === null) {
    const parsed = todoListSchema.safeParse(source);
    return parsed.success ? parsed.data : [];
  }
  const cached = parsedTodoLists.get(source);
  if (cached) return cached;
  const parsed = todoListSchema.safeParse(source);
  const todos = parsed.success ? parsed.data : [];
  parsedTodoLists.set(source, todos);
  return todos;
}

function parseView(raw: unknown): TodoView | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  if (parsedViews.has(raw)) return parsedViews.get(raw);
  const parsed = todoViewSchema.safeParse(raw);
  const view = parsed.success ? parsed.data : undefined;
  parsedViews.set(raw, view);
  return view;
}

function countCompleted(todos: Todo[]): number {
  const cached = completedCounts.get(todos);
  if (cached !== undefined) return cached;
  let completed = 0;
  for (const todo of todos) {
    if (todo.status === 'completed') completed++;
  }
  completedCounts.set(todos, completed);
  return completed;
}

export function getTodoPresentation(
  inputTodos: unknown,
  metadata?: { todos?: unknown; view?: unknown }
) {
  const todos = parseTodos(Array.isArray(metadata?.todos) ? metadata.todos : inputTodos);
  const view = parseView(metadata?.view);

  return {
    shown: view?.todos ?? todos,
    completed: countCompleted(todos),
    total: todos.length,
    hiddenBefore: view?.mode === 'compact' ? view.hiddenBefore : 0,
    hiddenAfter: view?.mode === 'compact' ? view.hiddenAfter : 0,
  };
}
