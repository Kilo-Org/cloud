/**
 * Canonical Durable Object and runtime topology for the SCIM Sync Worker.
 *
 * Both `wrangler.jsonc` and `wrangler.test.jsonc` mirror these declarations;
 * `test/unit/wrangler-config.test.ts` fails if either config drifts.
 */
export const DURABLE_OBJECT_BINDINGS = [{ name: 'SCIM_SYNC_DO', class_name: 'ScimSyncDO' }];

export const DURABLE_OBJECT_MIGRATIONS = [{ tag: 'v1', new_sqlite_classes: ['ScimSyncDO'] }];

export const COMPATIBILITY_DATE = '2026-06-03';

export const COMPATIBILITY_FLAGS = ['nodejs_compat'];

export const MODULE_RULES = [{ type: 'Text', globs: ['**/*.sql'], fallthrough: true }];
