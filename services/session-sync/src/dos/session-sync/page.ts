import { and, asc, eq, lte, or, sql } from 'drizzle-orm';

import { entities } from '../../db/sqlite-schema';
import { LIMITS, encodeCursor, kindSchema, type Cursor, type Principal } from '../../protocol';
import { live, raise, type Db } from './session';

type Row = typeof entities.$inferSelect;

/**
 * Values are validated and canonically serialized on write. Forward their stored
 * text verbatim instead of building a second object graph on every page read.
 */
function* pageChunks(
  sessionID: string,
  revision: number,
  position: number,
  rows: Row[],
  next: string | null
): Generator<string> {
  yield `{"version":1,"sessionID":${JSON.stringify(sessionID)},"revision":${revision},"position":${position},"entities":[`;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (index > 0) yield ',';
    const header = JSON.stringify({ kind: row.kind, id: row.id, revision: row.revision });
    yield header.slice(0, -1);
    if (row.value !== null) {
      yield ',"value":';
      yield row.value;
    } else {
      yield `,"blob":${JSON.stringify({ hash: row.blob_hash, bytes: row.blob_bytes })}`;
    }
    yield '}';
  }
  yield `],"next":${JSON.stringify(next)}}`;
}

/**
 * Reads one page of current entities in (kind, id) order after `cursor`.
 * A reader that passes the revision of its first page gets `revision_changed`
 * instead of a page that mixes two revisions.
 */
export function read(
  db: Db,
  principal: Principal,
  sessionID: string,
  input: { cursor?: Cursor; limit: number; revision?: number }
): ReadableStream<Uint8Array> {
  const meta = live(db, principal, sessionID);
  if (input.revision !== undefined && input.revision !== meta.revision) {
    raise('revision_changed', 'The session changed after the first page; restart the read', {
      revision: meta.revision,
    });
  }

  const after = input.cursor;
  const candidates = db
    .select({
      kind: entities.kind,
      id: entities.id,
      inline_bytes: entities.inline_bytes,
    })
    .from(entities)
    .where(
      after ? sql`(${entities.kind}, ${entities.id}) > (${after.kind}, ${after.id})` : undefined
    )
    .orderBy(asc(entities.kind), asc(entities.id))
    .limit(input.limit + 1)
    .as('candidates');
  const budgeted = db
    .select({
      kind: candidates.kind,
      id: candidates.id,
      ordinal: sql<number>`row_number() over (order by ${candidates.kind}, ${candidates.id})`.as(
        'ordinal'
      ),
      bytes:
        sql<number>`sum(${candidates.inline_bytes}) over (order by ${candidates.kind}, ${candidates.id} rows between unbounded preceding and current row)`.as(
          'bytes'
        ),
      candidate_count: sql<number>`count(*) over ()`.as('candidate_count'),
    })
    .from(candidates)
    .as('budgeted');
  const selected = db
    .select({
      kind: budgeted.kind,
      id: budgeted.id,
      candidate_count: budgeted.candidate_count,
    })
    .from(budgeted)
    .where(
      and(
        lte(budgeted.ordinal, input.limit),
        or(eq(budgeted.ordinal, 1), lte(budgeted.bytes, LIMITS.pageBytes))
      )
    )
    .as('selected');
  const rows = db
    .select({
      kind: entities.kind,
      id: entities.id,
      revision: entities.revision,
      value: entities.value,
      blob_hash: entities.blob_hash,
      blob_bytes: entities.blob_bytes,
      inline_bytes: entities.inline_bytes,
      candidate_count: selected.candidate_count,
    })
    .from(selected)
    .crossJoin(entities)
    .where(and(eq(entities.kind, selected.kind), eq(entities.id, selected.id)))
    .orderBy(asc(entities.kind), asc(entities.id))
    .all();

  for (const row of rows) {
    if (row.value === null && (row.blob_hash === null || row.blob_bytes === null)) {
      throw new Error(`Stored entity ${row.kind}/${row.id} has neither a value nor a blob`);
    }
  }

  const last = rows.at(-1);
  const candidateCount = rows[0]?.candidate_count ?? 0;
  const next =
    last && rows.length < candidateCount
      ? encodeCursor({ kind: kindSchema.parse(last.kind), id: last.id })
      : null;
  const chunks = pageChunks(sessionID, meta.revision, meta.position, rows, next);
  const encoder = new TextEncoder();
  return new ReadableStream({
    type: 'bytes',
    pull(controller) {
      const chunk = chunks.next();
      if (chunk.done) controller.close();
      else controller.enqueue(encoder.encode(chunk.value));
    },
    cancel() {
      chunks.return(undefined);
    },
  });
}
