import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { user_activity_tokens } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { canonicalizeApnsDeviceToken, isApnsDeviceToken } from './apns-device-token';

/** Rows for one token are one row per followed session; this bounds a legacy cleanup read. */
const LEGACY_TOKEN_ROW_LIMIT = 10_000;

/** Match a stored activity token to its canonical spelling, including legacy mixed-case rows. */
export function storedActivityTokenMatches(token: string): SQL {
  const canonical = canonicalizeApnsDeviceToken(token);
  return isApnsDeviceToken(canonical)
    ? sql`lower(${user_activity_tokens.token}) = ${canonical}`
    : eq(user_activity_tokens.token, canonical);
}

/** Match every stored activity token other than the canonical spelling of this token. */
export function storedActivityTokenDiffers(token: string): SQL {
  const canonical = canonicalizeApnsDeviceToken(token);
  return isApnsDeviceToken(canonical)
    ? sql`lower(${user_activity_tokens.token}) <> ${canonical}`
    : sql`${user_activity_tokens.token} <> ${canonical}`;
}

/** Match any of the given activity tokens in its canonical spelling. */
export function storedActivityTokenIn(tokens: readonly string[]): SQL {
  const canonical = tokens.map(canonicalizeApnsDeviceToken);
  const hex = canonical.filter(token => isApnsDeviceToken(token));
  const other = canonical.filter(token => !isApnsDeviceToken(token));
  const clauses: SQL[] = [];
  if (hex.length > 0) {
    clauses.push(inArray(sql`lower(${user_activity_tokens.token})`, hex));
  }
  if (other.length > 0) {
    clauses.push(inArray(user_activity_tokens.token, other));
  }
  if (clauses.length === 0) return sql`false`;
  return clauses.length === 1 ? clauses[0] : (or(...clauses) ?? sql`false`);
}

const WIDGET_RETIREMENT_SESSION_PREFIX = '\u001fwidget-retirement';

/** Session key keeping one account's widget tombstone apart from other session rows. */
export function widgetRetirementSession(userId: string): string {
  return `${WIDGET_RETIREMENT_SESSION_PREFIX}:${userId}`;
}

/**
 * Match `buildWidgetOwnershipPredicate`'s SQL `coalesce(predicate, false)` semantics for a
 * single loaded row across claim and retire modes.
 */
export function widgetOwnershipAllows(
  row: Pick<
    StoredActivityTokenRow,
    'grantId' | 'grantRevision' | 'retiredAt' | 'operationSequence'
  >,
  grantId: string | null,
  grantRevision: number | null,
  sequence: number,
  mode: 'claim' | 'retire'
): boolean {
  const allowsSequence =
    mode === 'retire'
      ? row.operationSequence <= sequence
      : row.retiredAt === null
        ? row.operationSequence <= sequence
        : row.operationSequence < sequence;
  if (grantId === null) {
    return row.grantId === null && allowsSequence;
  }
  if (row.grantId === null) return true;
  if (row.grantId === grantId) return allowsSequence;
  if (grantRevision === null) return false;
  return row.grantRevision === null || row.grantRevision < grantRevision;
}

type ActivityTokenKind = (typeof user_activity_tokens.$inferSelect)['kind'];

export type StoredActivityTokenRow = {
  id: string;
  userId: string;
  token: string;
  kind: ActivityTokenKind;
  sessionId: string | null;
  grantId: string | null;
  grantRevision: number | null;
  retiredAt: string | null;
  operationSequence: number;
  updatedAt: string | null;
};

/**
 * Which spelling's state survives when one session holds several spellings of a token.
 * A grant-bound row outranks a legacy row regardless of age; within the same ownership
 * class the newer grant revision, then the newer operation sequence, then a retirement,
 * then the newest row wins.
 */
function outranksStoredActivityTokenRow(
  left: StoredActivityTokenRow,
  right: StoredActivityTokenRow
): boolean {
  const leftGrantBound = left.grantId !== null;
  const rightGrantBound = right.grantId !== null;
  if (leftGrantBound !== rightGrantBound) return leftGrantBound;
  if (leftGrantBound) {
    const leftRevision = left.grantRevision ?? Number.NEGATIVE_INFINITY;
    const rightRevision = right.grantRevision ?? Number.NEGATIVE_INFINITY;
    if (leftRevision !== rightRevision) return leftRevision > rightRevision;
  }
  if (left.operationSequence !== right.operationSequence) {
    return left.operationSequence > right.operationSequence;
  }
  const leftRetired = left.retiredAt !== null;
  const rightRetired = right.retiredAt !== null;
  if (leftRetired !== rightRetired) return leftRetired;
  const byTime = (left.updatedAt ?? '').localeCompare(right.updatedAt ?? '');
  if (byTime !== 0) return byTime > 0;
  return left.id.localeCompare(right.id) > 0;
}

export type LoadedStoredActivityTokenRows = {
  rows: StoredActivityTokenRow[];
  complete: boolean;
};

const ACTIVITY_TOKEN_COLUMNS = {
  id: user_activity_tokens.id,
  userId: user_activity_tokens.user_id,
  token: user_activity_tokens.token,
  kind: user_activity_tokens.kind,
  sessionId: user_activity_tokens.session_id,
  grantId: user_activity_tokens.grant_id,
  grantRevision: user_activity_tokens.grant_revision,
  retiredAt: user_activity_tokens.retired_at,
  operationSequence: user_activity_tokens.operation_sequence,
  updatedAt: user_activity_tokens.updated_at,
};

/**
 * Load one token row set once. `LIMIT 10001` distinguishes a complete scan from a truncated
 * one; truncated scans discard the ignored row prefix so callers fall back to targeted reads.
 * With `stopAtForeignUserId`, a token held by another account's non-widget row returns just
 * that row so the conflict is rejected without scanning a large row set.
 */
export async function loadStoredActivityTokenRows(
  tx: DrizzleTransaction,
  token: string,
  options: { stopAtForeignUserId?: string } = {}
): Promise<LoadedStoredActivityTokenRows> {
  const canonical = canonicalizeApnsDeviceToken(token);
  if (!isApnsDeviceToken(canonical)) return { rows: [], complete: true };
  const tokenMatch = storedActivityTokenMatches(canonical);
  const filters: SQL[] = [tokenMatch];
  if (options.stopAtForeignUserId !== undefined) {
    const foreignUserId = options.stopAtForeignUserId;
    const foreignWhere = sql`
      lower(foreign_row.token) = ${canonical}
      and foreign_row.user_id <> ${foreignUserId}
      and foreign_row.kind <> 'ios_widget'
    `;
    filters.push(
      sql`(
        not exists (
          select 1 from "user_activity_tokens" as foreign_row where ${foreignWhere}
        )
        or ${user_activity_tokens.id} = (
          select foreign_row.id
          from "user_activity_tokens" as foreign_row
          where ${foreignWhere}
          limit 1
        )
      )`
    );
  }
  const fetched = await tx
    .select(ACTIVITY_TOKEN_COLUMNS)
    .from(user_activity_tokens)
    .where(and(...filters))
    .limit(LEGACY_TOKEN_ROW_LIMIT + 1);
  if (fetched.length > LEGACY_TOKEN_ROW_LIMIT) {
    return { rows: [], complete: false };
  }
  return { rows: fetched, complete: true };
}

/**
 * Fold legacy mixed-case spellings of one hex token into its canonical lowercase form.
 * One row survives per session: a grant-bound row beats a legacy row, a tombstone keeps
 * its ownership state, and the surviving row keeps the highest operation sequence seen
 * for its own grant.
 */
export type CanonicalizeStoredActivityTokensOptions = {
  /** Fold only the given account's rows, leaving every other account's rows untouched. */
  userId?: string;
  /** Fold only rows of this kind. */
  kind?: ActivityTokenKind;
  /** Keep the surviving row's stored spelling when another row occupies the canonical one. */
  preserveSpelling?: boolean;
  /** Fold widget rows together as one installation. */
  foldWidgetSessions?: boolean;
  /** Account whose scoped widget retirement session is folded back into the installation row. */
  widgetRetirementUserId?: string;
};

async function selectActivityTokenRows(
  tx: DrizzleTransaction,
  canonical: string,
  options: CanonicalizeStoredActivityTokensOptions
): Promise<StoredActivityTokenRow[]> {
  const filters: SQL[] = [storedActivityTokenMatches(canonical)];
  if (options.userId !== undefined) {
    filters.push(eq(user_activity_tokens.user_id, options.userId));
  }
  if (options.kind !== undefined) {
    filters.push(eq(user_activity_tokens.kind, options.kind));
  }
  return tx
    .select(ACTIVITY_TOKEN_COLUMNS)
    .from(user_activity_tokens)
    .where(and(...filters))
    .limit(LEGACY_TOKEN_ROW_LIMIT);
}

export async function canonicalizeStoredActivityTokens(
  tx: DrizzleTransaction,
  token: string,
  options: CanonicalizeStoredActivityTokensOptions = {}
): Promise<number> {
  const canonical = canonicalizeApnsDeviceToken(token);
  if (!isApnsDeviceToken(canonical)) return 0;
  const rows = await selectActivityTokenRows(tx, canonical, options);
  const { foldedCount } = await canonicalizeActivityTokenRows(
    tx,
    canonical,
    rows,
    options,
    undefined
  );
  return foldedCount;
}

/**
 * Canonicalize a previously loaded row set without re-reading the table when the scan was
 * complete. When truncated, fall back to the existing targeted query and null-session probe.
 */
export async function canonicalizeLoadedActivityTokens(
  tx: DrizzleTransaction,
  token: string,
  loaded: LoadedStoredActivityTokenRows,
  options: CanonicalizeStoredActivityTokensOptions = {}
): Promise<{ foldedCount: number; survivors: StoredActivityTokenRow[] }> {
  const canonical = canonicalizeApnsDeviceToken(token);
  if (!isApnsDeviceToken(canonical)) return { foldedCount: 0, survivors: [] };

  let rows: StoredActivityTokenRow[];
  let knownNullSessionOccupied: boolean | undefined;
  if (loaded.complete) {
    rows = loaded.rows.filter(
      row =>
        (options.userId === undefined || row.userId === options.userId) &&
        (options.kind === undefined || row.kind === options.kind)
    );
    knownNullSessionOccupied = loaded.rows.some(row => row.sessionId === null);
  } else {
    rows = await selectActivityTokenRows(tx, canonical, options);
    knownNullSessionOccupied = undefined;
  }
  return canonicalizeActivityTokenRows(tx, canonical, rows, options, knownNullSessionOccupied);
}

async function canonicalizeActivityTokenRows(
  tx: DrizzleTransaction,
  canonical: string,
  rows: StoredActivityTokenRow[],
  options: CanonicalizeStoredActivityTokensOptions,
  knownNullSessionOccupied: boolean | undefined
): Promise<{ foldedCount: number; survivors: StoredActivityTokenRow[] }> {
  if (rows.length === 0) return { foldedCount: 0, survivors: [] };

  // One row survives per session key: null sessions are distinct from every string
  // session, and duplicate spellings of an installation row fold together regardless
  // of which account wrote them. A scoped retirement session keeps its own key.
  const sessions = new Map<string | null, StoredActivityTokenRow[]>();
  for (const row of rows) {
    const group = sessions.get(row.sessionId);
    if (group === undefined) {
      sessions.set(row.sessionId, [row]);
    } else {
      group.push(row);
    }
  }

  const removedIds: string[] = [];
  const plans: Array<{
    survivor: StoredActivityTokenRow;
    maxSequence: number;
    clearCandidate: boolean;
  }> = [];
  for (const group of sessions.values()) {
    const first = group[0];
    if (first === undefined) continue;
    let survivor = first;
    for (const row of group.slice(1)) {
      if (outranksStoredActivityTokenRow(row, survivor)) survivor = row;
    }
    let maxSequence = survivor.operationSequence;
    for (const row of group) {
      if (row.id !== survivor.id) removedIds.push(row.id);
      if (row.grantId === survivor.grantId && row.operationSequence > maxSequence) {
        maxSequence = row.operationSequence;
      }
    }
    const clearCandidate =
      options.foldWidgetSessions === true &&
      !options.preserveSpelling &&
      options.widgetRetirementUserId !== undefined &&
      survivor.kind === 'ios_widget' &&
      survivor.userId === options.widgetRetirementUserId &&
      survivor.sessionId === widgetRetirementSession(options.widgetRetirementUserId);
    plans.push({ survivor, maxSequence, clearCandidate });
  }

  let nullSessionOccupied = false;
  if (plans.some(plan => plan.clearCandidate)) {
    if (knownNullSessionOccupied !== undefined) {
      nullSessionOccupied = knownNullSessionOccupied;
    } else {
      const [occupied] = await tx
        .select({ id: user_activity_tokens.id })
        .from(user_activity_tokens)
        .where(and(storedActivityTokenMatches(canonical), isNull(user_activity_tokens.session_id)))
        .limit(1);
      nullSessionOccupied = occupied !== undefined;
    }
  }
  const planned = plans.map(plan => ({
    ...plan,
    clearSession: plan.clearCandidate && !nullSessionOccupied,
  }));

  const skipRenameIds = new Set<string>();
  if (!options.preserveSpelling) {
    const renameBuckets = new Map<string, typeof planned>();
    for (const plan of planned) {
      const finalSession = plan.clearSession ? null : plan.survivor.sessionId;
      const key = `${canonical}\u0000${finalSession ?? '\u0000null'}`;
      const bucket = renameBuckets.get(key);
      if (bucket === undefined) {
        renameBuckets.set(key, [plan]);
      } else {
        bucket.push(plan);
      }
    }
    for (const bucket of renameBuckets.values()) {
      if (bucket.length < 2) continue;
      const keeper = bucket.find(plan => plan.survivor.token === canonical) ?? bucket[0];
      for (const plan of bucket) {
        if (plan !== keeper) skipRenameIds.add(plan.survivor.id);
      }
    }
  }

  const updates: Array<{
    id: string;
    targetToken: string;
    maxSequence: number;
    clearSession: boolean;
  }> = [];
  const survivors: StoredActivityTokenRow[] = [];
  for (const plan of planned) {
    const { survivor, maxSequence, clearSession } = plan;
    const finalToken =
      options.preserveSpelling || skipRenameIds.has(survivor.id) ? survivor.token : canonical;
    survivors.push({
      ...survivor,
      token: finalToken,
      sessionId: clearSession ? null : survivor.sessionId,
      operationSequence: maxSequence,
    });
    if (finalToken !== survivor.token || clearSession || survivor.operationSequence < maxSequence) {
      updates.push({ id: survivor.id, targetToken: finalToken, maxSequence, clearSession });
    }
  }
  if (removedIds.length > 0) {
    await tx.delete(user_activity_tokens).where(inArray(user_activity_tokens.id, removedIds));
  }
  if (updates.length > 0) {
    const values = sql.join(
      updates.map(
        update =>
          sql`(${update.id}::uuid, ${update.targetToken}::text, ${update.maxSequence}::bigint, ${update.clearSession}::boolean)`
      ),
      sql`, `
    );
    await tx.execute(sql`
      update "user_activity_tokens" as token_row
      set "token" = planned.token,
          "operation_sequence" = planned.operation_sequence,
          "session_id" = case when planned.clear_session then null else token_row.session_id end
      from (values ${values}) as planned(id, token, operation_sequence, clear_session)
      where token_row.id = planned.id
    `);
  }
  return { foldedCount: rows.length, survivors };
}
