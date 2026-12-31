import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type TodosOutputs = inferRouterOutputs<MobileRouter>['todos'];

export type TodoList = TodosOutputs['lists']['list'][number];
export type TodoItem = TodosOutputs['items']['list'][number];
export type TodoUpNextItem = TodosOutputs['items']['upNext'][number];
export type TodoLinkedSession = TodoItem['sessions'][number];
export type TodoItemDetail = TodosOutputs['items']['get'];
export type TodoCandidate = TodosOutputs['items']['candidatesForSession'][number];

export const TODO_LIST_DEFAULTS = ['organizationId', 'gitUrl', 'mode', 'model', 'variant'] as const;
export type TodoListDefaults = Pick<TodoList, (typeof TODO_LIST_DEFAULTS)[number]>;
