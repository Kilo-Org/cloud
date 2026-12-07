import { drizzle } from 'drizzle-orm/durable-sqlite';
import { requests } from '../../src/db/sqlite-schema';
import { MAX_REQUESTS } from '../../src/util/constants';

export const webhookRequest = {
  method: 'POST',
  path: '/webhook',
  queryString: null,
  headers: {},
  body: '{}',
  contentType: 'application/json',
  sourceIp: null,
};

export function requestHistoryRow(
  id: string,
  createdAt: number,
  status: (typeof requests.$inferInsert)['process_status']
): typeof requests.$inferInsert {
  return {
    id,
    timestamp: new Date(createdAt * 1000).toISOString(),
    created_at: createdAt,
    method: 'POST',
    path: webhookRequest.path,
    headers: '{}',
    body: '{}',
    process_status: status,
  };
}

export function seedTerminalRequestHistory(storage: DurableObjectStorage): void {
  const db = drizzle(storage);
  for (let i = 0; i < MAX_REQUESTS + 2; i++) {
    db.insert(requests)
      .values(requestHistoryRow(`terminal-${i}`, i + 3, i % 2 === 0 ? 'success' : 'failed'))
      .run();
  }
}
