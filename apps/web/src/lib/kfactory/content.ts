import { and, eq, inArray, lt } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { contentVersions } from './schema';
import { invalidateKFactoryTaskContentReads } from './task-content-reads';

export class KFactoryContentUnavailableError extends Error {
  constructor() {
    super('KFactory content version is not available');
  }
}

export const KFACTORY_CONTENT_READ_CONCURRENCY = 8;
export const KFACTORY_CONTENT_TEXT_CACHE_TTL_MS = 5 * 60 * 1_000;
export const KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES = 1_024;
export const KFACTORY_CONTENT_TEXT_CACHE_MAX_TOTAL_CHARS = 8 * 1024 * 1024;
export const KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRY_CHARS = 100_000;

type CachedContentText = {
  ownerId: string;
  contentId: string;
  objectKey: string;
  text: string;
  expiresAt: number;
};

const contentTextCache = new Map<string, CachedContentText>();
let contentTextCacheTotalChars = 0;
let contentTextCacheGeneration = 0;

function contentCacheKey(ownerId: string, contentId: string): string {
  return `${ownerId.length}:${ownerId}:${contentId}`;
}

function removeContentCacheEntry(key: string): void {
  const entry = contentTextCache.get(key);
  if (!entry) return;
  contentTextCache.delete(key);
  contentTextCacheTotalChars -= entry.text.length;
}

function pruneExpiredContentCacheEntries(now: number): void {
  for (const [key, entry] of contentTextCache) {
    if (now >= entry.expiresAt) removeContentCacheEntry(key);
  }
}

function getCachedContentText(
  ownerId: string,
  contentId: string,
  objectKey: string
): string | undefined {
  const key = contentCacheKey(ownerId, contentId);
  const entry = contentTextCache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt || entry.objectKey !== objectKey) {
    removeContentCacheEntry(key);
    return undefined;
  }
  contentTextCache.delete(key);
  contentTextCache.set(key, entry);
  return entry.text;
}

function setCachedContentText(entry: CachedContentText): void {
  if (entry.text.length > KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRY_CHARS) return;
  if (entry.text.length > KFACTORY_CONTENT_TEXT_CACHE_MAX_TOTAL_CHARS) return;
  const key = contentCacheKey(entry.ownerId, entry.contentId);
  removeContentCacheEntry(key);
  contentTextCache.set(key, entry);
  contentTextCacheTotalChars += entry.text.length;
  while (
    contentTextCache.size > KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES ||
    contentTextCacheTotalChars > KFACTORY_CONTENT_TEXT_CACHE_MAX_TOTAL_CHARS
  ) {
    const oldestKey = contentTextCache.keys().next().value;
    if (oldestKey === undefined) break;
    removeContentCacheEntry(oldestKey);
  }
}

export function invalidateKFactoryContentCacheForOwner(ownerId: string): void {
  contentTextCacheGeneration += 1;
  for (const [key, entry] of contentTextCache) {
    if (entry.ownerId === ownerId) removeContentCacheEntry(key);
  }
}

export async function readKFactoryContentTexts(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  contentIds: readonly string[]
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(contentIds)];
  if (uniqueIds.length === 0) return new Map();

  const cacheGeneration = contentTextCacheGeneration;
  pruneExpiredContentCacheEntries(Date.now());
  const versions = await db
    .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
    .from(contentVersions)
    .where(
      and(
        inArray(contentVersions.id, uniqueIds),
        eq(contentVersions.ownerId, ownerId),
        eq(contentVersions.state, 'ready')
      )
    );
  if (versions.length !== uniqueIds.length) {
    throw new KFactoryContentUnavailableError();
  }

  const keyById = new Map(versions.map(version => [version.id, version.objectKey]));
  const texts = new Map<string, string>();
  const misses: Array<{ id: string; objectKey: string }> = [];
  for (const id of uniqueIds) {
    const objectKey = keyById.get(id);
    if (!objectKey) throw new KFactoryContentUnavailableError();
    const cached = getCachedContentText(ownerId, id, objectKey);
    if (cached !== undefined) {
      texts.set(id, cached);
    } else {
      misses.push({ id, objectKey });
    }
  }

  if (misses.length > 0) {
    const fetched = new Map<string, string>();
    let nextIndex = 0;
    let failed = false;
    let failure: unknown;
    const workerCount = Math.min(KFACTORY_CONTENT_READ_CONCURRENCY, misses.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!failed) {
        const index = nextIndex++;
        if (index >= misses.length) return;
        const miss = misses[index];
        try {
          const stream = await store.get(miss.objectKey);
          if (!stream) throw new KFactoryContentUnavailableError();
          fetched.set(miss.id, await new Response(stream).text());
        } catch (error) {
          if (!failed) {
            failed = true;
            failure = error;
          }
          return;
        }
      }
    });
    await Promise.all(workers);
    if (failed) throw failure;

    const cacheIsCurrent = contentTextCacheGeneration === cacheGeneration;
    const expiresAt = Date.now() + KFACTORY_CONTENT_TEXT_CACHE_TTL_MS;
    for (const miss of misses) {
      const text = fetched.get(miss.id);
      if (text === undefined) throw new KFactoryContentUnavailableError();
      texts.set(miss.id, text);
      if (!cacheIsCurrent) continue;
      setCachedContentText({
        ownerId,
        contentId: miss.id,
        objectKey: miss.objectKey,
        text,
        expiresAt,
      });
    }
  }

  return texts;
}

export const KFACTORY_CONTENT_INSERT_BATCH_SIZE = 500;
export const KFACTORY_CONTENT_UPLOAD_CONCURRENCY = 4;
export const KFACTORY_CONTENT_CLEANUP_CONCURRENCY = 4;

function chunkContentRows<T>(rows: readonly T[]): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < rows.length; index += KFACTORY_CONTENT_INSERT_BATCH_SIZE) {
    batches.push(rows.slice(index, index + KFACTORY_CONTENT_INSERT_BATCH_SIZE));
  }
  return batches;
}

function createPendingKFactoryContentRow(): { id: string; objectKey: string } {
  const id = randomUUID();
  return { id, objectKey: `content/${id}` };
}

async function insertPendingKFactoryContentVersion(
  db: KFactoryDatabase,
  ownerId: string
): Promise<{ id: string; objectKey: string }> {
  const row = createPendingKFactoryContentRow();
  await db.insert(contentVersions).values({ id: row.id, ownerId, objectKey: row.objectKey });
  return row;
}

export async function stageKFactoryContent(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  text: string
): Promise<string> {
  const { id, objectKey } = await insertPendingKFactoryContentVersion(db, ownerId);
  await store.put(objectKey, text);
  return id;
}

async function uploadStagedTexts(
  store: KFactoryBlobStore,
  staged: ReadonlyArray<{ id: string; objectKey: string }>,
  texts: readonly string[],
  attempted: Array<{ id: string; objectKey: string }>
): Promise<void> {
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async () => {
    while (!failed) {
      const index = nextIndex++;
      if (index >= staged.length) return;
      const row = staged[index];
      if (!row) return;
      try {
        attempted.push(row);
        await store.put(row.objectKey, texts[index] ?? '');
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }
  };
  const workerCount = Math.min(KFACTORY_CONTENT_UPLOAD_CONCURRENCY, staged.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (failed) throw firstError;
}

export async function stageKFactoryContentBatch(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  texts: readonly string[]
): Promise<string[]> {
  if (texts.length === 0) return [];
  const staged: Array<{ id: string; objectKey: string }> = [];
  const attempted: Array<{ id: string; objectKey: string }> = [];
  try {
    for (let start = 0; start < texts.length; start += KFACTORY_CONTENT_INSERT_BATCH_SIZE) {
      const count = Math.min(KFACTORY_CONTENT_INSERT_BATCH_SIZE, texts.length - start);
      const rows = Array.from({ length: count }, createPendingKFactoryContentRow);
      await db
        .insert(contentVersions)
        .values(rows.map(row => ({ id: row.id, ownerId, objectKey: row.objectKey })));
      staged.push(...rows);
    }
    await uploadStagedTexts(store, staged, texts, attempted);
    return staged.map(row => row.id);
  } catch (error) {
    await discardPendingKFactoryContent(
      db,
      store,
      ownerId,
      staged.map(row => row.id),
      { objectKeysToDelete: new Set(attempted.map(row => row.objectKey)) }
    );
    throw error;
  }
}

export async function discardPendingKFactoryContent(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  versionIds: readonly string[],
  options?: { objectKeysToDelete?: ReadonlySet<string> }
): Promise<number> {
  if (versionIds.length === 0) return 0;
  let claimedRows: Array<{ id: string; objectKey: string }>;
  try {
    claimedRows = await db
      .update(contentVersions)
      .set({ state: 'abandoned' })
      .where(
        and(
          eq(contentVersions.ownerId, ownerId),
          inArray(contentVersions.id, [...versionIds]),
          eq(contentVersions.state, 'pending')
        )
      )
      .returning({ id: contentVersions.id, objectKey: contentVersions.objectKey });
  } catch {
    console.warn('KFactory staged content cleanup delayed');
    return 0;
  }

  let discarded = 0;
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < claimedRows.length) {
      const index = nextIndex++;
      const row = claimedRows[index];
      if (!row) return;
      try {
        if (
          options?.objectKeysToDelete === undefined ||
          options.objectKeysToDelete.has(row.objectKey)
        ) {
          invalidateKFactoryTaskContentReads({ store, ownerId, objectKey: row.objectKey });
          await store.delete(row.objectKey);
        }
        await db
          .delete(contentVersions)
          .where(
            and(
              eq(contentVersions.id, row.id),
              eq(contentVersions.ownerId, ownerId),
              eq(contentVersions.state, 'abandoned')
            )
          );
        discarded += 1;
      } catch {
        console.warn('KFactory staged content cleanup delayed');
      }
    }
  };
  const workerCount = Math.min(KFACTORY_CONTENT_CLEANUP_CONCURRENCY, claimedRows.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return discarded;
}

export async function publishKFactoryContent(
  tx: KFactoryTransaction,
  ownerId: string,
  versionId: string
) {
  const [published] = await tx
    .update(contentVersions)
    .set({ state: 'ready' })
    .where(
      and(
        eq(contentVersions.id, versionId),
        eq(contentVersions.ownerId, ownerId),
        eq(contentVersions.state, 'pending')
      )
    )
    .returning({ id: contentVersions.id });
  if (!published) throw new KFactoryContentUnavailableError();
  return published;
}

export async function publishKFactoryContentBatch(
  tx: KFactoryTransaction,
  ownerId: string,
  versionIds: readonly string[]
): Promise<void> {
  const uniqueIds = [...new Set(versionIds)];
  if (uniqueIds.length === 0) return;
  const publishedIds = new Set<string>();
  for (const batch of chunkContentRows(uniqueIds)) {
    const published = await tx
      .update(contentVersions)
      .set({ state: 'ready' })
      .where(
        and(
          eq(contentVersions.ownerId, ownerId),
          inArray(contentVersions.id, batch),
          eq(contentVersions.state, 'pending')
        )
      )
      .returning({ id: contentVersions.id });
    for (const row of published) publishedIds.add(row.id);
  }
  if (
    publishedIds.size !== uniqueIds.length ||
    uniqueIds.some(versionId => !publishedIds.has(versionId))
  ) {
    throw new KFactoryContentUnavailableError();
  }
}

export async function assertKFactoryContentReady(
  tx: KFactoryTransaction,
  ownerId: string,
  versionId: string
) {
  const [version] = await tx
    .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
    .from(contentVersions)
    .where(
      and(
        eq(contentVersions.id, versionId),
        eq(contentVersions.ownerId, ownerId),
        eq(contentVersions.state, 'ready')
      )
    )
    .limit(1);
  if (!version) throw new KFactoryContentUnavailableError();
  return version;
}

export async function assertKFactoryContentReadyBatch(
  tx: KFactoryTransaction,
  ownerId: string,
  versionIds: readonly string[]
): Promise<Array<{ id: string; objectKey: string }>> {
  const uniqueIds = [...new Set(versionIds)];
  if (uniqueIds.length === 0) return [];
  const versions: Array<{ id: string; objectKey: string }> = [];
  const foundIds = new Set<string>();
  for (const batch of chunkContentRows(uniqueIds)) {
    const rows = await tx
      .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
      .from(contentVersions)
      .where(
        and(
          eq(contentVersions.ownerId, ownerId),
          inArray(contentVersions.id, batch),
          eq(contentVersions.state, 'ready')
        )
      );
    for (const row of rows) {
      if (foundIds.has(row.id)) continue;
      foundIds.add(row.id);
      versions.push(row);
    }
  }
  if (foundIds.size !== uniqueIds.length || uniqueIds.some(id => !foundIds.has(id))) {
    throw new KFactoryContentUnavailableError();
  }
  return versions;
}

export async function hasReadyKFactoryContent(
  db: KFactoryDatabase,
  ownerId: string,
  versionId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: contentVersions.id })
    .from(contentVersions)
    .where(
      and(
        eq(contentVersions.ownerId, ownerId),
        eq(contentVersions.id, versionId),
        eq(contentVersions.state, 'ready')
      )
    )
    .limit(1);
  return row !== undefined;
}

export async function readKFactoryContent(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  versionId: string
) {
  const [stream] = await readKFactoryContents(db, store, ownerId, [versionId]);
  return stream ?? null;
}

export async function readKFactoryContents(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  versionIds: readonly string[]
): Promise<Array<ReadableStream<Uint8Array> | null>> {
  if (versionIds.length === 0) return [];
  const uniqueIds = [...new Set(versionIds)];
  const rows = await db
    .select({ id: contentVersions.id, key: contentVersions.objectKey })
    .from(contentVersions)
    .where(
      and(
        eq(contentVersions.ownerId, ownerId),
        inArray(contentVersions.id, uniqueIds),
        eq(contentVersions.state, 'ready')
      )
    );
  const keyById = new Map(rows.map(row => [row.id, row.key]));
  const results = await Promise.allSettled(
    versionIds.map(versionId => {
      const key = keyById.get(versionId);
      return key === undefined ? Promise.resolve(null) : store.get(key);
    })
  );
  const failure = results.find(result => result.status === 'rejected');
  if (failure?.status === 'rejected') {
    await Promise.allSettled(
      results.map(result =>
        result.status === 'fulfilled' && result.value ? result.value.cancel() : undefined
      )
    );
    throw failure.reason;
  }
  return results.map(result => (result.status === 'fulfilled' ? result.value : null));
}

export async function cleanAbandonedKFactoryContent(
  db: KFactoryDatabase,
  store: KFactoryBlobStore
) {
  const cutoff = new Date(Date.now() - 60 * 60 * 1_000);
  const candidates = await db
    .select({ id: contentVersions.id })
    .from(contentVersions)
    .where(
      and(
        lt(contentVersions.createdAt, cutoff),
        inArray(contentVersions.state, ['pending', 'abandoned'])
      )
    )
    .orderBy(contentVersions.createdAt, contentVersions.id)
    .limit(25);
  if (candidates.length === 0) return 0;

  const abandoned = await db
    .update(contentVersions)
    .set({ state: 'abandoned' })
    .where(
      and(
        inArray(
          contentVersions.id,
          candidates.map(candidate => candidate.id)
        ),
        inArray(contentVersions.state, ['pending', 'abandoned'])
      )
    )
    .returning({
      id: contentVersions.id,
      ownerId: contentVersions.ownerId,
      key: contentVersions.objectKey,
    });

  let deleted = 0;
  for (const row of abandoned) {
    invalidateKFactoryTaskContentReads({ store, ownerId: row.ownerId, objectKey: row.key });
    await store.delete(row.key);
    await db.delete(contentVersions).where(eq(contentVersions.id, row.id));
    deleted++;
  }
  return deleted;
}
