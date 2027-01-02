import { sessionLiveTodoStatusSchema } from '@kilocode/session-ingest-contracts';
import * as z from 'zod';
import {
  arrayItemsMatch,
  createBoundedCache,
  isTodoCacheMiss,
  TODO_CACHE_MAX_ENTRIES,
  TODO_CACHE_TTL_MS,
} from './todo-cache';

const todoSchema = z.object({
  content: z.string(),
  status: sessionLiveTodoStatusSchema,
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

export const TODO_PRESENTATION_CACHE_MAX_ENTRIES = TODO_CACHE_MAX_ENTRIES;
export const TODO_PRESENTATION_CACHE_TTL_MS = TODO_CACHE_TTL_MS;

type ParsedTodoList = { todos: Todo[]; completed: number };
type CachedTodoList = ParsedTodoList & { sourceItems: unknown[] | null };

const todoListCache = createBoundedCache<object, CachedTodoList>();
const viewCache = createBoundedCache<object, TodoView | undefined>();

export function invalidateTodoPresentationCache(): void {
  todoListCache.clear();
  viewCache.clear();
}

function parseTodoList(source: unknown): ParsedTodoList {
  const parsed = todoListSchema.safeParse(source);
  const todos = parsed.success ? parsed.data : [];
  let completed = 0;
  for (const todo of todos) {
    if (todo.status === 'completed') completed++;
  }
  return { todos, completed };
}

function parseTodos(source: unknown): ParsedTodoList {
  if (typeof source !== 'object' || source === null) return parseTodoList(source);
  const now = Date.now();
  const cached = todoListCache.read(source, now);
  if (!isTodoCacheMiss(cached) && arrayItemsMatch(source, cached.sourceItems)) return cached;
  const parsed = parseTodoList(source);
  const entry: CachedTodoList = {
    ...parsed,
    sourceItems: Array.isArray(source) ? source.slice() : null,
  };
  todoListCache.write(source, entry, now);
  return entry;
}

function parseView(raw: unknown): TodoView | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const now = Date.now();
  const cached = viewCache.read(raw, now);
  if (!isTodoCacheMiss(cached)) return cached;
  const parsed = todoViewSchema.safeParse(raw);
  const view = parsed.success ? parsed.data : undefined;
  viewCache.write(raw, view, now);
  return view;
}

export function getTodoPresentation(
  inputTodos: unknown,
  metadata?: { todos?: unknown; view?: unknown }
) {
  const parsedTodos = parseTodos(Array.isArray(metadata?.todos) ? metadata.todos : inputTodos);
  const view = parseView(metadata?.view);

  return {
    shown: view?.todos ?? parsedTodos.todos,
    completed: parsedTodos.completed,
    total: parsedTodos.todos.length,
    hiddenBefore: view?.mode === 'compact' ? view.hiddenBefore : 0,
    hiddenAfter: view?.mode === 'compact' ? view.hiddenAfter : 0,
  };
}
