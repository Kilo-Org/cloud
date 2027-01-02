import type { ConfigurationJournalPage, JournalPage, TaskSummary } from './api-types';
import type { SmokeClient, SmokeResponse } from './client';
import { assertSmoke, assertSmokeEqual } from './runner';

export type JsonErrorBody = { error?: string };

export async function expectEmptyDenied(promise: Promise<SmokeResponse<string>>): Promise<void> {
  const response = await promise;
  assertSmokeEqual(response.status, 404, 'expected empty 404 denial');
  assertSmokeEqual(response.body, '', 'expected empty denial body');
  const cacheControl = response.headers.get('cache-control') ?? '';
  assertSmoke(
    cacheControl.includes('private') && cacheControl.includes('no-store'),
    'denial responses must be private, no-store'
  );
}

export async function expectErrorCode<T extends JsonErrorBody>(
  promise: Promise<SmokeResponse<T>>,
  status: number,
  code: string
): Promise<void> {
  const response = await promise;
  assertSmokeEqual(response.status, status, 'expected error status');
  assertSmokeEqual(response.body?.error, code, `expected error ${code}`);
}

export async function expectNotFoundWithoutContent(
  promise: Promise<SmokeResponse<string>>,
  forbiddenMarkers: string[]
): Promise<void> {
  const response = await promise;
  assertSmokeEqual(response.status, 404, 'expected 404 not found');
  const cacheControl = response.headers.get('cache-control') ?? '';
  assertSmoke(cacheControl.includes('no-store'), 'not-found responses must not be cacheable');
  for (const marker of forbiddenMarkers) {
    assertSmoke(!response.body.includes(marker), 'not-found response leaked protected content');
  }
  assertSmoke(response.body.length <= 32, 'not-found response body is not minimal');
}

const DISPATCH_LIKE_KEY =
  /(dispatch|worker|session|lease|runtime|repository|pullrequest|delivery)/i;

export function findDispatchLikeKeys(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findDispatchLikeKeys(item, `${path}[${index}]`));
  }
  if (typeof value !== 'object' || value === null) return [];
  const results: string[] = [];
  for (const [key, entry] of Object.entries(value)) {
    const entryPath = path ? `${path}.${key}` : key;
    if (DISPATCH_LIKE_KEY.test(key)) results.push(entryPath);
    results.push(...findDispatchLikeKeys(entry, entryPath));
  }
  return results;
}

export function assertNoDispatchFields(value: unknown, label: string): void {
  const keys = findDispatchLikeKeys(value);
  assertSmoke(
    keys.length === 0,
    `${label} exposes dispatch-like fields: ${keys.slice(0, 5).join(', ')}`
  );
}

export const TASK_LIST_PAGE_LIMIT = 100;
export const TASK_LIST_MAX_PAGES = 50;

export type TaskListPage<TTask = TaskSummary> = {
  tasks: TTask[];
  nextCursor?: string | null;
};

export async function paginateTaskList<TTask>(
  client: SmokeClient,
  onPage: (page: TaskListPage<TTask>, pageNumber: number) => void
): Promise<void> {
  let cursor: string | null = null;
  for (let page = 1; page <= TASK_LIST_MAX_PAGES; page += 1) {
    const response: SmokeResponse<TaskListPage<TTask>> = await client.request<TaskListPage<TTask>>(
      '/api/kfactory/tasks',
      { query: { limit: TASK_LIST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) } }
    );
    onPage(response.body, page);
    cursor = response.body.nextCursor ?? null;
    if (!cursor) return;
  }
  assertSmoke(
    false,
    `task list pagination exceeded ${TASK_LIST_MAX_PAGES} pages with a live cursor`
  );
}

export async function listAllTasks(client: SmokeClient): Promise<TaskSummary[]> {
  const tasks: TaskSummary[] = [];
  await paginateTaskList<TaskSummary>(client, page => {
    tasks.push(...page.tasks);
  });
  return tasks;
}

const JOURNAL_MAX_PAGES = 50;

async function paginateJournal<
  TEntry,
  TPage extends { entries: TEntry[]; nextCursor: string | null },
>(
  client: SmokeClient,
  path: string,
  pageSize: number
): Promise<{ entries: TEntry[]; pages: number }> {
  const entries: TEntry[] = [];
  let cursor: string | null = null;
  let pages = 0;
  for (let attempt = 0; attempt < JOURNAL_MAX_PAGES; attempt += 1) {
    const response: SmokeResponse<TPage> = await client.request<TPage>(path, {
      query: { limit: pageSize, cursor },
    });
    pages += 1;
    entries.push(...response.body.entries);
    cursor = response.body.nextCursor;
    if (!cursor) return { entries, pages };
  }
  assertSmoke(false, `journal pagination exceeded ${JOURNAL_MAX_PAGES} pages with a live cursor`);
}

export async function readTaskJournal(
  client: SmokeClient,
  taskId: string,
  pageSize = 100
): Promise<{ entries: JournalPage['entries']; pages: number }> {
  return paginateJournal<JournalPage['entries'][number], JournalPage>(
    client,
    `/api/kfactory/tasks/${taskId}/journal`,
    pageSize
  );
}

export async function readConfigurationJournal(
  client: SmokeClient,
  configurationId: string,
  pageSize = 100
): Promise<{ entries: ConfigurationJournalPage['entries']; pages: number }> {
  return paginateJournal<ConfigurationJournalPage['entries'][number], ConfigurationJournalPage>(
    client,
    `/api/kfactory/configurations/${configurationId}/journal`,
    pageSize
  );
}

export function countActions(
  entries: Array<{ action: string }>,
  predicate: (entry: { action: string }) => boolean = () => true
): number {
  return entries.filter(predicate).length;
}

export function hasField(value: unknown, field: string): boolean {
  return typeof value === 'object' && value !== null && field in value;
}
