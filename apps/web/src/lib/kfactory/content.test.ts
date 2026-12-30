import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { KFactoryBlobStore } from './blob-store';
import {
  KFactoryContentUnavailableError,
  KFACTORY_CONTENT_STAGING_CHUNK_SIZE,
  discardPendingKFactoryContent,
  publishKFactoryContent,
  publishKFactoryContentBatch,
  readKFactoryContent,
  stageKFactoryContent,
  stageKFactoryContentBatch,
} from './content';
import type { KFactoryDatabase } from './database';
import { applyKFactoryMigrations } from './migrate';
import { contentVersions } from './schema';

jest.setTimeout(120_000);

function createCountingDb(pool: pg.Pool) {
  const statements: string[] = [];
  const countingDb = drizzle(pool, {
    logger: {
      logQuery: (query: string) => {
        statements.push(query);
      },
    },
  });
  return { countingDb: countingDb as KFactoryDatabase, statements };
}

function countStatements(statements: readonly string[], pattern: RegExp) {
  return statements.filter(statement => pattern.test(statement)).length;
}

async function contentStates(db: KFactoryDatabase, ownerId: string) {
  return db
    .select({ id: contentVersions.id, state: contentVersions.state })
    .from(contentVersions)
    .where(eq(contentVersions.ownerId, ownerId));
}

async function readText(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  id: string
) {
  const stream = await readKFactoryContent(db, store, ownerId, id);
  if (!stream) return null;
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    new Uint8Array(await new Response(stream).arrayBuffer())
  );
}

describe('KFactory content staging and publication with real PostgreSQL', () => {
  const databaseName = `factory_content_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory content tests require loopback PostgreSQL');
    }
    const config = {
      host: url.hostname,
      port: url.port ? Number(url.port) : 5432,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
    admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    client = new pg.Client({ ...config, database: databaseName });
    await client.connect();
    await applyKFactoryMigrations(client);
    pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory test connection failed'));
    db = drizzle(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  });

  it('stages chunks concurrently in bounded batches and publishes content in one update', async () => {
    const objects = new Map<string, string>();
    let activeUploads = 0;
    let maxActiveUploads = 0;
    const store: KFactoryBlobStore = {
      put: async (key, text) => {
        activeUploads += 1;
        maxActiveUploads = Math.max(maxActiveUploads, activeUploads);
        await new Promise<void>(resolve => setImmediate(resolve));
        objects.set(key, text);
        activeUploads -= 1;
      },
      get: async key => {
        const text = objects.get(key);
        return text === undefined ? null : new Response(text).body;
      },
      delete: async key => {
        objects.delete(key);
      },
    };
    const ownerId = `content-owner-${randomUUID()}`;
    const texts = Array.from(
      { length: KFACTORY_CONTENT_STAGING_CHUNK_SIZE + 4 },
      (_, index) => `content body ${index}`
    );
    const { countingDb, statements } = createCountingDb(pool!);

    const ids = await stageKFactoryContentBatch(countingDb, store, ownerId, texts);

    expect(ids).toHaveLength(texts.length);
    expect(new Set(ids).size).toBe(texts.length);
    expect(objects.size).toBe(texts.length);
    expect(maxActiveUploads).toBeGreaterThan(1);
    expect(maxActiveUploads).toBeLessThanOrEqual(KFACTORY_CONTENT_STAGING_CHUNK_SIZE);
    expect(countStatements(statements, /insert into "factory"\."content_versions"/i)).toBe(
      Math.ceil(texts.length / KFACTORY_CONTENT_STAGING_CHUNK_SIZE)
    );

    statements.length = 0;
    await countingDb.transaction(tx => publishKFactoryContentBatch(tx, ownerId, ids));
    expect(countStatements(statements, /update "factory"\."content_versions"/i)).toBe(1);
    for (const [index, id] of ids.entries()) {
      expect(await readText(db, store, ownerId, id)).toBe(texts[index]);
    }
  });

  it('skips all database and blob work for empty batch input', async () => {
    const store: KFactoryBlobStore = {
      put: async () => {
        throw new Error('Unexpected upload');
      },
      get: async () => null,
      delete: async () => {
        throw new Error('Unexpected delete');
      },
    };
    const ownerId = `content-empty-${randomUUID()}`;
    const { countingDb, statements } = createCountingDb(pool!);

    await expect(stageKFactoryContentBatch(countingDb, store, ownerId, [])).resolves.toEqual([]);
    expect(statements).toHaveLength(0);
  });

  it('waits for in-flight uploads before cleaning up every confirmed pending row on failure', async () => {
    const objects = new Map<string, string>();
    let putsStarted = 0;
    let releaseAllPuts!: () => void;
    const allPutsStarted = new Promise<void>(resolve => {
      releaseAllPuts = resolve;
    });
    let failUpload!: (error: Error) => void;
    const failGate = new Promise<void>((_, reject) => {
      failUpload = reject;
    });
    let releaseSlowUpload!: () => void;
    const slowGate = new Promise<void>(resolve => {
      releaseSlowUpload = resolve;
    });
    let slowSettled = false;
    let deleteBeforeSlowSettled = false;
    const deletedKeys: string[] = [];
    const store: KFactoryBlobStore = {
      put: async (key, text) => {
        putsStarted += 1;
        if (putsStarted === 3) releaseAllPuts();
        if (text === 'failing upload') {
          objects.set(key, text);
          await failGate;
        } else if (text === 'slow upload') {
          await slowGate;
          objects.set(key, text);
          slowSettled = true;
        } else {
          objects.set(key, text);
        }
      },
      get: async key => {
        const text = objects.get(key);
        return text === undefined ? null : new Response(text).body;
      },
      delete: async key => {
        if (!slowSettled) deleteBeforeSlowSettled = true;
        deletedKeys.push(key);
        objects.delete(key);
      },
    };
    const ownerId = `content-failure-${randomUUID()}`;
    const { countingDb } = createCountingDb(pool!);

    let settled = false;
    const staging = stageKFactoryContentBatch(countingDb, store, ownerId, [
      'failing upload',
      'slow upload',
      'quick upload',
    ]);
    const observed = staging.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await allPutsStarted;
    failUpload(new Error('Blob write confirmation failed'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(deletedKeys).toHaveLength(0);

    releaseSlowUpload();
    await expect(staging).rejects.toThrow('Blob write confirmation failed');
    await observed;
    expect(slowSettled).toBe(true);
    expect(deleteBeforeSlowSettled).toBe(false);
    expect(deletedKeys).toHaveLength(3);
    expect(objects.size).toBe(0);
    expect(await contentStates(db, ownerId)).toEqual([]);
  });

  it('rolls back a partial batch publish when any requested version is not pending and owned', async () => {
    const objects = new Map<string, string>();
    const store: KFactoryBlobStore = {
      put: async (key, text) => {
        objects.set(key, text);
      },
      get: async key => {
        const text = objects.get(key);
        return text === undefined ? null : new Response(text).body;
      },
      delete: async key => {
        objects.delete(key);
      },
    };
    const ownerId = `content-rollback-${randomUUID()}`;
    const otherOwnerId = `content-other-${randomUUID()}`;
    const first = await stageKFactoryContent(db, store, ownerId, 'first pending');
    const second = await stageKFactoryContent(db, store, ownerId, 'second pending');
    const foreign = await stageKFactoryContent(db, store, otherOwnerId, 'foreign pending');
    const missing = randomUUID();

    for (const invalidId of [foreign, missing]) {
      await expect(
        db.transaction(tx => publishKFactoryContentBatch(tx, ownerId, [first, invalidId]))
      ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
      const states = await contentStates(db, ownerId);
      expect(states.find(row => row.id === first)?.state).toBe('pending');
      expect(states.find(row => row.id === second)?.state).toBe('pending');
    }

    const { countingDb, statements } = createCountingDb(pool!);
    statements.length = 0;
    await countingDb.transaction(tx => publishKFactoryContentBatch(tx, ownerId, [first]));
    expect(countStatements(statements, /update "factory"\."content_versions"/i)).toBe(1);
    expect(
      await db
        .select({ id: contentVersions.id })
        .from(contentVersions)
        .where(and(eq(contentVersions.ownerId, ownerId), eq(contentVersions.state, 'ready')))
    ).toEqual([{ id: first }]);

    await expect(
      db.transaction(tx => publishKFactoryContentBatch(tx, ownerId, [first, second]))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    expect(
      await db
        .select({ id: contentVersions.id, state: contentVersions.state })
        .from(contentVersions)
        .where(
          and(eq(contentVersions.ownerId, ownerId), inArray(contentVersions.id, [first, second]))
        )
    ).toEqual(
      expect.arrayContaining([
        { id: first, state: 'ready' },
        { id: second, state: 'pending' },
      ])
    );

    await db.transaction(tx => publishKFactoryContent(tx, ownerId, second));
    const abandoned = await stageKFactoryContent(db, store, ownerId, 'abandoned pending');
    await discardPendingKFactoryContent(db, store, ownerId, [abandoned]);
    const third = await stageKFactoryContent(db, store, ownerId, 'third pending');
    await expect(
      db.transaction(tx => publishKFactoryContentBatch(tx, ownerId, [third, abandoned]))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    expect((await contentStates(db, ownerId)).find(row => row.id === third)?.state).toBe('pending');
  });
});
