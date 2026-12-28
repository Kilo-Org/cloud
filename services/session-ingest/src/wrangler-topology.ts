/**
 * Canonical Durable Object topology for the Session Ingest Worker.
 *
 * Both `wrangler.jsonc` and `wrangler.test.jsonc` mirror these bindings and
 * migrations; `wrangler-config.test.ts` fails if either config drifts.
 */
export const DURABLE_OBJECT_BINDINGS = [
  { name: 'SESSION_INGEST_DO', class_name: 'SessionIngestDO' },
  { name: 'SESSION_ACCESS_CACHE_DO', class_name: 'SessionAccessCacheDO' },
  { name: 'USER_CONNECTION_DO', class_name: 'UserConnectionDO' },
  { name: 'CONNECTION_TICKET_DO', class_name: 'ConnectionTicketDO' },
  { name: 'TENANT_CONNECTION_DO', class_name: 'TenantConnectionDO' },
];

export const DURABLE_OBJECT_MIGRATIONS = [
  { tag: 'v1', new_sqlite_classes: ['SessionIngestDO', 'SessionAccessCacheDO'] },
  { tag: 'v2', new_sqlite_classes: ['UserConnectionDO'] },
  { tag: 'v3', new_sqlite_classes: ['ConnectionTicketDO'] },
  { tag: 'v4', new_sqlite_classes: ['TenantConnectionDO'] },
];
