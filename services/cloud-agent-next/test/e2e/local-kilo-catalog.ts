import assert from 'node:assert/strict';
import { z } from 'zod';

const object = z.record(z.string(), z.unknown());
const PAGE_BOUND = 20;

function record(value: unknown): Record<string, unknown> {
  const parsed = object.safeParse(value);
  return parsed.success ? parsed.data : {};
}

export async function* workspaceCatalogPages(
  fetchPage: (cursor: string | undefined) => Promise<unknown>
): AsyncGenerator<Record<string, unknown>> {
  let page = record(await fetchPage(undefined));
  const cursors = new Set<string>();
  for (let index = 0; index < PAGE_BOUND; index++) {
    for (const item of z.array(object).parse(page.items)) {
      yield item;
    }
    if (typeof page.cursor !== 'string') return;
    assert(!cursors.has(page.cursor), 'Workspace pagination repeated its cursor');
    cursors.add(page.cursor);
    page = record(await fetchPage(page.cursor));
  }
  throw new Error('Workspace catalog exceeded the integration pagination bound');
}
