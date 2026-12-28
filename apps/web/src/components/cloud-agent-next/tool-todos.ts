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

export const TODO_PRESENTATION_CACHE_MAX_ENTRIES = 256;
export const TODO_PRESENTATION_CACHE_TTL_MS = 30_000;

const CACHE_MISS = Symbol('todo-presentation-cache-miss');

type CacheEntry<T> = { value: T; expiresAt: number };

function createBoundedObjectCache<T>() {
  const entries = new Map<object, CacheEntry<T>>();
  const pruneExpired = (now: number): void => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key);
    }
  };
  return {
    read(key: object, now: number): T | typeof CACHE_MISS {
      pruneExpired(now);
      const entry = entries.get(key);
      if (!entry) return CACHE_MISS;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    write(key: object, value: T, now: number): void {
      pruneExpired(now);
      entries.delete(key);
      entries.set(key, { value, expiresAt: now + TODO_PRESENTATION_CACHE_TTL_MS });
      while (entries.size > TODO_PRESENTATION_CACHE_MAX_ENTRIES) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
    },
    clear(): void {
      entries.clear();
    },
  };
}

type ParsedTodoList = { todos: Todo[]; completed: number };
type CachedTodoList = ParsedTodoList & { sourceItems: unknown[] | null };

const todoListCache = createBoundedObjectCache<CachedTodoList>();
const viewCache = createBoundedObjectCache<TodoView | undefined>();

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

function matchesCachedSource(source: unknown, cached: CachedTodoList): boolean {
  if (!Array.isArray(source)) return cached.sourceItems === null;
  const items = cached.sourceItems;
  if (items === null || items.length !== source.length) return false;
  for (let index = 0; index < items.length; index++) {
    if (items[index] !== source[index]) return false;
  }
  return true;
}

function parseTodos(source: unknown): ParsedTodoList {
  if (typeof source !== 'object' || source === null) return parseTodoList(source);
  const now = Date.now();
  const cached = todoListCache.read(source, now);
  if (cached !== CACHE_MISS && matchesCachedSource(source, cached)) return cached;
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
  if (cached !== CACHE_MISS) return cached;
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
