import { and, asc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { invalidateKFactoryContentCacheForOwner } from './content';
import type { KFactoryDatabase } from './database';
import { contentVersions, instructionVersions } from './schema';

export type KFactoryErasureBlobKind = 'content' | 'instructions';

export type KFactoryErasureBlobRow = {
  kind: KFactoryErasureBlobKind;
  id: string;
  objectKey: string;
  /** PostgreSQL timestamptz rendered in UTC with full microsecond precision. */
  createdAt: string;
};

export type KFactoryErasureOwner = string | readonly string[];

export type KFactoryErasureCursor = {
  kind: KFactoryErasureBlobKind;
  createdAt: string;
  id: string;
};

export function encodeKFactoryErasureCursor(cursor: KFactoryErasureCursor): string {
  return `${cursor.kind}|${cursor.createdAt}|${cursor.id}`;
}

export function decodeKFactoryErasureCursor(
  value: string | undefined
): KFactoryErasureCursor | undefined {
  if (!value) return undefined;
  const first = value.indexOf('|');
  const second = value.indexOf('|', first + 1);
  if (first <= 0 || second <= first) return undefined;
  const kind = value.slice(0, first);
  if (kind !== 'content' && kind !== 'instructions') return undefined;
  const createdAt = value.slice(first + 1, second);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(createdAt)) return undefined;
  if (Number.isNaN(Date.parse(createdAt))) return undefined;
  const id = value.slice(second + 1);
  if (!id) return undefined;
  return { kind, createdAt, id };
}

function createdAtText(
  column: typeof contentVersions.createdAt | typeof instructionVersions.createdAt
) {
  return sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

function contentCursorFilter(cursor: KFactoryErasureCursor | undefined) {
  if (!cursor) return undefined;
  const cursorAt = sql`${cursor.createdAt}::timestamptz`;
  return or(
    gt(contentVersions.createdAt, cursorAt),
    and(eq(contentVersions.createdAt, cursorAt), gt(contentVersions.id, cursor.id))
  );
}

function instructionCursorFilter(cursor: KFactoryErasureCursor | undefined) {
  if (!cursor) return undefined;
  const cursorAt = sql`${cursor.createdAt}::timestamptz`;
  return or(
    gt(instructionVersions.createdAt, cursorAt),
    and(eq(instructionVersions.createdAt, cursorAt), gt(instructionVersions.id, cursor.id))
  );
}

function ownerIds(owner: KFactoryErasureOwner): readonly string[] {
  return typeof owner === 'string' ? [owner] : owner;
}

function contentOwnerFilter(owner: KFactoryErasureOwner) {
  const ids = ownerIds(owner);
  const sole = ids.length === 1 ? ids[0] : undefined;
  return sole !== undefined
    ? eq(contentVersions.ownerId, sole)
    : inArray(contentVersions.ownerId, ids);
}

function instructionOwnerFilter(owner: KFactoryErasureOwner) {
  const ids = ownerIds(owner);
  const sole = ids.length === 1 ? ids[0] : undefined;
  return sole !== undefined
    ? eq(instructionVersions.ownerId, sole)
    : inArray(instructionVersions.ownerId, ids);
}

async function selectContentRows(
  db: KFactoryDatabase,
  ownerId: KFactoryErasureOwner,
  after: KFactoryErasureCursor | undefined,
  limit: number
) {
  const afterFilter = contentCursorFilter(after);
  const ownerFilter = contentOwnerFilter(ownerId);
  return db
    .select({
      id: contentVersions.id,
      objectKey: contentVersions.objectKey,
      createdAt: createdAtText(contentVersions.createdAt),
    })
    .from(contentVersions)
    .where(afterFilter ? and(ownerFilter, afterFilter) : ownerFilter)
    .orderBy(asc(contentVersions.createdAt), asc(contentVersions.id))
    .limit(limit + 1);
}

async function selectInstructionRows(
  db: KFactoryDatabase,
  ownerId: KFactoryErasureOwner,
  after: KFactoryErasureCursor | undefined,
  limit: number
) {
  const afterFilter = instructionCursorFilter(after);
  const ownerFilter = instructionOwnerFilter(ownerId);
  return db
    .select({
      id: instructionVersions.id,
      objectKey: instructionVersions.objectKey,
      createdAt: createdAtText(instructionVersions.createdAt),
    })
    .from(instructionVersions)
    .where(afterFilter ? and(ownerFilter, afterFilter) : ownerFilter)
    .orderBy(asc(instructionVersions.createdAt), asc(instructionVersions.id))
    .limit(limit + 1);
}

function cursorForRow(row: KFactoryErasureBlobRow): KFactoryErasureCursor {
  return { kind: row.kind, createdAt: row.createdAt, id: row.id };
}

/**
 * Lists up to `limit` owner-scoped content and instruction versions in a stable
 * cursor order. Content versions are traversed first, then instruction versions.
 */
export async function listKFactoryOwnerBlobBatch(
  db: KFactoryDatabase,
  ownerId: KFactoryErasureOwner,
  cursor: KFactoryErasureCursor | undefined,
  limit: number
): Promise<{ rows: KFactoryErasureBlobRow[]; lastCursor?: KFactoryErasureCursor }> {
  const pageLimit = Math.max(1, limit);
  const rows: KFactoryErasureBlobRow[] = [];

  if (!cursor || cursor.kind === 'content') {
    const after = cursor?.kind === 'content' ? cursor : undefined;
    const contentRows = await selectContentRows(db, ownerId, after, pageLimit);
    const page = contentRows.slice(0, pageLimit);
    rows.push(
      ...page.map(row => ({
        kind: 'content' as const,
        id: row.id,
        objectKey: row.objectKey,
        createdAt: row.createdAt,
      }))
    );
    if (contentRows.length > pageLimit || rows.length >= pageLimit) {
      const last = rows[rows.length - 1];
      return { rows, lastCursor: last ? cursorForRow(last) : undefined };
    }
  }

  const afterInstructions = cursor?.kind === 'instructions' ? cursor : undefined;
  const remaining = pageLimit - rows.length;
  const lastRow = () => rows[rows.length - 1];
  if (remaining <= 0) {
    const last = lastRow();
    return { rows, lastCursor: last ? cursorForRow(last) : undefined };
  }
  const instructionRows = await selectInstructionRows(db, ownerId, afterInstructions, remaining);
  const page = instructionRows.slice(0, remaining);
  rows.push(
    ...page.map(row => ({
      kind: 'instructions' as const,
      id: row.id,
      objectKey: row.objectKey,
      createdAt: row.createdAt,
    }))
  );
  const last = lastRow();
  return { rows, lastCursor: last ? cursorForRow(last) : undefined };
}

export async function countKFactoryOwnerBlobRows(
  db: KFactoryDatabase,
  ownerId: KFactoryErasureOwner
): Promise<number> {
  const [content] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(contentVersions)
    .where(contentOwnerFilter(ownerId));
  const [instruction] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(instructionVersions)
    .where(instructionOwnerFilter(ownerId));
  return Number(content?.count ?? 0) + Number(instruction?.count ?? 0);
}

export function isKFactoryBlobMissingError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error && typeof error.name === 'string' ? error.name : '';
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  let status: number | undefined;
  if ('status' in error && typeof error.status === 'number') status = error.status;
  else if ('statusCode' in error && typeof error.statusCode === 'number') status = error.statusCode;
  return (
    status === 404 ||
    name === 'NotFound' ||
    name === 'NoSuchKey' ||
    name === 'BlobNotFoundError' ||
    code === 'NotFound' ||
    code === 'NoSuchKey' ||
    code === 'BlobNotFoundError'
  );
}

export async function eraseKFactoryOwnerData(
  db: KFactoryDatabase,
  ownerId: string
): Promise<number> {
  const result = await db.execute<{ deleted_count?: number | string }>(
    sql`select factory.erase_owner_data(${ownerId}) as deleted_count`
  );
  invalidateKFactoryContentCacheForOwner(ownerId);
  return Number(result.rows[0]?.deleted_count ?? 0);
}
