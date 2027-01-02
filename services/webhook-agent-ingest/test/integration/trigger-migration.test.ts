import { env, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it } from 'vitest';
import migrations from '../../drizzle/migrations';
import { triggerConfig } from '../../src/db/sqlite-schema';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';

const legacyTriggerConfig = sqliteTable('trigger_config', {
  trigger_id: text('trigger_id'),
  namespace: text('namespace'),
  user_id: text('user_id'),
  created_at: text('created_at'),
  prompt_template: text('prompt_template'),
  github_repo: text('github_repo'),
  profile_id: text('profile_id'),
  mode: text('mode'),
  model: text('model'),
});

const legacyRequests = sqliteTable('requests', {
  id: text('id'),
  timestamp: text('timestamp'),
  method: text('method'),
  path: text('path'),
  headers: text('headers'),
  body: text('body'),
});

describe('trigger config migrations', () => {
  it('preserves saved configuration and requests and defaults new settings off', async () => {
    const stub = env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName('user/migration/preservation'));
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAll();
      const db = drizzle(state.storage);
      await migrate(db, {
        ...migrations,
        journal: {
          ...migrations.journal,
          entries: migrations.journal.entries.filter(entry => entry.idx < 6),
        },
      });
      db.insert(legacyTriggerConfig)
        .values({
          trigger_id: 'preserved',
          namespace: 'user/migration',
          user_id: 'migration',
          created_at: '2026-10-22T12:00:00Z',
          prompt_template: '{{body}}',
          github_repo: 'owner/repo',
          profile_id: 'saved-profile',
          mode: 'code',
          model: 'model',
        })
        .run();
      db.insert(legacyRequests)
        .values({
          id: 'saved-request',
          timestamp: '2026-10-22T12:00:00Z',
          method: 'POST',
          path: '/',
          headers: '{}',
          body: ' preserved body ',
        })
        .run();
      await migrate(db, migrations);
      // The object was constructed before storage was wiped and manually migrated, so refresh
      // its cached schema state before reading through it.
      (instance as unknown as { schemaDropped: boolean }).schemaDropped = false;
      expect(await instance.getConfig()).toMatchObject({
        triggerId: 'preserved',
        profileId: 'saved-profile',
        bodySchema: null,
        environmentId: null,
        githubRepo: 'owner/repo',
        skipIfRunning: false,
      });
      const savedRow = drizzle(state.storage)
        .select({
          registryRowId: triggerConfig.registry_row_id,
          registryCreatedAtMs: triggerConfig.registry_created_at_ms,
          configGeneration: triggerConfig.config_generation,
        })
        .from(triggerConfig)
        .get();
      expect(savedRow).toEqual({
        registryRowId: null,
        registryCreatedAtMs: null,
        configGeneration: 0,
      });
      expect(await instance.getRequest('saved-request')).toMatchObject({
        body: ' preserved body ',
        processStatus: 'captured',
      });
    });
  });
});
