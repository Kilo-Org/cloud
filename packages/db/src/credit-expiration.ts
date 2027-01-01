import type { credit_transactions, CreditTransaction } from './schema';
import {
  credit_transactions as creditTransactionsTable,
  kilocode_users,
  organizations,
} from './schema';
import type { WorkerDb } from './client';
import { and, eq, gt, inArray, isNotNull, isNull, notExists, or, sql, type SQL } from 'drizzle-orm';
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * The columns the expiration computation reads, declared once. The loader
 * projection and `ExpiringTransaction` both derive from this map: a required
 * column cannot leave the projection without a type error, and the optional-key
 * list cannot name a column the map does not select.
 */
const expiringTransactionColumns = {
  id: creditTransactionsTable.id,
  amount_microdollars: creditTransactionsTable.amount_microdollars,
  expiration_baseline_microdollars_used:
    creditTransactionsTable.expiration_baseline_microdollars_used,
  consumed_microdollars: creditTransactionsTable.consumed_microdollars,
  retired_microdollars: creditTransactionsTable.retired_microdollars,
  paid_credit_policy: creditTransactionsTable.paid_credit_policy,
  credit_source: creditTransactionsTable.credit_source,
  source_transaction_id: creditTransactionsTable.source_transaction_id,
  expiry_date: creditTransactionsTable.expiry_date,
  description: creditTransactionsTable.description,
  is_free: creditTransactionsTable.is_free,
} as const;

type ExpiringTransactionColumn = keyof typeof expiringTransactionColumns;

/** Lot columns a caller may omit; the computation reads an absent one as unset. */
const optionalExpiringTransactionColumns = [
  'consumed_microdollars',
  'retired_microdollars',
  'paid_credit_policy',
  'credit_source',
  'source_transaction_id',
] as const satisfies readonly ExpiringTransactionColumn[];

type OptionalExpiringTransactionColumn = (typeof optionalExpiringTransactionColumns)[number];

export type ExpiringTransaction = Pick<
  CreditTransaction,
  Exclude<ExpiringTransactionColumn, OptionalExpiringTransactionColumn>
> &
  Partial<Pick<CreditTransaction, OptionalExpiringTransactionColumn>>;

export type DrizzleTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];
export type EntityForExpiration = { id: string; microdollars_used: number };
export type OrganizationForExpiration = EntityForExpiration & {
  next_credit_expiration_at: string | null;
  total_microdollars_acquired: number;
};
export type ExpirationResult = {
  newTransactions: (typeof credit_transactions.$inferInsert)[];
  newBaselines: Map<CreditTransaction['id'], number>;
};

/** Expiry ordering: null never expires, otherwise the parsed instant. */
function expiryMillis(value: string | null): number {
  return value === null ? Infinity : Date.parse(value);
}

type SortedCreditLot<T extends ExpiringTransaction> = {
  transaction: T;
  expiryDate: string | null;
  expiryMs: number;
};

function sortCreditLots<T extends ExpiringTransaction>(transactions: T[]): SortedCreditLot<T>[] {
  return transactions
    .filter(transaction => transaction.amount_microdollars > 0)
    .map(transaction => {
      const expiryDate = transaction.expiry_date;
      return { transaction, expiryDate, expiryMs: expiryMillis(expiryDate) };
    })
    .sort((a, b) => a.expiryMs - b.expiryMs || a.transaction.id.localeCompare(b.transaction.id));
}

/** Categories that close a credit lot before its expiry can be processed. */
export const CREDIT_EXPIRATION_CLOSURE_CATEGORIES = [
  'credits_expired',
  'orb_credit_expired',
  'orb_credit_voided',
] as const;
export type CreditExpirationClosureKind = 'expired' | 'voided';
const CREDIT_EXPIRATION_CLOSURE_KIND_BY_CATEGORY: Partial<
  Record<(typeof CREDIT_EXPIRATION_CLOSURE_CATEGORIES)[number], CreditExpirationClosureKind>
> = {
  orb_credit_voided: 'voided',
};
/** How a closure-category transaction ended its grant, or null for any other category. */
export function creditExpirationClosureKind(
  creditCategory: string | null
): CreditExpirationClosureKind | null {
  if (
    creditCategory === null ||
    !(CREDIT_EXPIRATION_CLOSURE_CATEGORIES as readonly string[]).includes(creditCategory)
  ) {
    return null;
  }
  return (
    CREDIT_EXPIRATION_CLOSURE_KIND_BY_CATEGORY[
      creditCategory as (typeof CREDIT_EXPIRATION_CLOSURE_CATEGORIES)[number]
    ] ?? 'expired'
  );
}
/** Original grant IDs already closed by a closure-category transaction. */
export function closedCreditGrantIds(
  transactions: Array<{ original_transaction_id: string | null; credit_category: string | null }>
): Set<string> {
  const closedCategories = new Set<string>(CREDIT_EXPIRATION_CLOSURE_CATEGORIES);
  return new Set(
    transactions.flatMap(t =>
      t.original_transaction_id !== null && closedCategories.has(t.credit_category ?? '')
        ? [t.original_transaction_id]
        : []
    )
  );
}

type CreditExposureLot = Pick<
  ExpiringTransaction,
  'amount_microdollars' | 'consumed_microdollars' | 'retired_microdollars'
>;

type NextExpirationLot = Pick<
  ExpiringTransaction,
  'id' | 'expiry_date' | 'amount_microdollars' | 'consumed_microdollars' | 'retired_microdollars'
>;

function lotExposure(transaction: CreditExposureLot) {
  return Math.max(
    0,
    transaction.amount_microdollars -
      (transaction.consumed_microdollars ?? 0) -
      (transaction.retired_microdollars ?? 0)
  );
}

function hasRemainingCreditExposure(transaction: CreditExposureLot): boolean {
  return lotExposure(transaction) > 0;
}

/**
 * The canonical next-expiration selection rule: the earliest non-null expiry among lots that are
 * not being expired in the current pass and still have remaining exposure.
 */
export function earliestUnexpiredExpiry(
  transactions: ReadonlyArray<NextExpirationLot>,
  expiredTransactionIds: ReadonlySet<string | null | undefined>
): string | null {
  let earliest: string | null = null;
  let earliestMs = Infinity;
  for (const transaction of transactions) {
    if (expiredTransactionIds.has(transaction.id)) continue;
    if (!hasRemainingCreditExposure(transaction)) continue;
    const expiry = transaction.expiry_date;
    if (expiry === null) continue;
    const ms = expiryMillis(expiry);
    if (earliest === null || ms < earliestMs) {
      earliest = expiry;
      earliestMs = ms;
    }
  }
  return earliest;
}

/**
 * The SQL form of the canonical next-expiration rule, used by pointer refresh paths so they select
 * the same open, non-exhausted lots as `earliestUnexpiredExpiry`.
 */
export function nextExpirationPointerCondition(
  tx: DrizzleTransaction,
  ownerCondition: SQL | undefined
): SQL {
  const closures = alias(creditTransactionsTable, 'pointer_closures');
  const condition = and(
    ownerCondition ?? sql`false`,
    gt(creditTransactionsTable.amount_microdollars, 0),
    sql`${creditTransactionsTable.amount_microdollars} > ${creditTransactionsTable.consumed_microdollars} + ${creditTransactionsTable.retired_microdollars}`,
    isNotNull(creditTransactionsTable.expiry_date),
    notExists(
      tx
        .select({ id: closures.id })
        .from(closures)
        .where(
          and(
            eq(closures.original_transaction_id, creditTransactionsTable.id),
            inArray(closures.credit_category, [...CREDIT_EXPIRATION_CLOSURE_CATEGORIES])
          )
        )
    )
  );
  return condition ?? sql`false`;
}

/**
 * A node in an AVL tree of strictly disjoint, non-adjacent claimed intervals `[start, end)` in
 * initial-baseline coordinates. `totalLen` is the sum of interval lengths in the subtree.
 */
type ClaimedIntervalNode = {
  start: number;
  end: number;
  left: ClaimedIntervalNode | null;
  right: ClaimedIntervalNode | null;
  height: number;
  totalLen: number;
};

function intervalHeight(node: ClaimedIntervalNode | null): number {
  return node === null ? 0 : node.height;
}

function intervalTotalLen(node: ClaimedIntervalNode | null): number {
  return node === null ? 0 : node.totalLen;
}

function updateIntervalNode(node: ClaimedIntervalNode): void {
  node.height = 1 + Math.max(intervalHeight(node.left), intervalHeight(node.right));
  node.totalLen =
    node.end - node.start + intervalTotalLen(node.left) + intervalTotalLen(node.right);
}

function rotateIntervalRight(root: ClaimedIntervalNode): ClaimedIntervalNode {
  const newRoot = root.left;
  if (newRoot === null) return root;
  root.left = newRoot.right;
  newRoot.right = root;
  updateIntervalNode(root);
  updateIntervalNode(newRoot);
  return newRoot;
}

function rotateIntervalLeft(root: ClaimedIntervalNode): ClaimedIntervalNode {
  const newRoot = root.right;
  if (newRoot === null) return root;
  root.right = newRoot.left;
  newRoot.left = root;
  updateIntervalNode(root);
  updateIntervalNode(newRoot);
  return newRoot;
}

function rebalanceIntervalNode(root: ClaimedIntervalNode): ClaimedIntervalNode {
  updateIntervalNode(root);
  const balance = intervalHeight(root.left) - intervalHeight(root.right);
  if (balance > 1) {
    const left = root.left;
    if (left === null) return root;
    if (intervalHeight(left.left) < intervalHeight(left.right)) {
      root.left = rotateIntervalLeft(left);
    }
    return rotateIntervalRight(root);
  }
  if (balance < -1) {
    const right = root.right;
    if (right === null) return root;
    if (intervalHeight(right.right) < intervalHeight(right.left)) {
      root.right = rotateIntervalRight(right);
    }
    return rotateIntervalLeft(root);
  }
  return root;
}

function insertIntervalNode(
  root: ClaimedIntervalNode | null,
  node: ClaimedIntervalNode
): ClaimedIntervalNode {
  if (root === null) return node;
  if (node.start < root.start) {
    const left = insertIntervalNode(root.left, node);
    root.left = left;
    if (intervalHeight(left) - intervalHeight(root.right) > 1) {
      if (node.start < left.start) return rotateIntervalRight(root);
      root.left = rotateIntervalLeft(left);
      return rotateIntervalRight(root);
    }
  } else {
    const right = insertIntervalNode(root.right, node);
    root.right = right;
    if (intervalHeight(right) - intervalHeight(root.left) > 1) {
      if (node.start > right.start) return rotateIntervalLeft(root);
      root.right = rotateIntervalRight(right);
      return rotateIntervalLeft(root);
    }
  }
  updateIntervalNode(root);
  return root;
}

function minIntervalNode(node: ClaimedIntervalNode): ClaimedIntervalNode {
  let current = node;
  while (current.left !== null) current = current.left;
  return current;
}

function deleteIntervalNode(
  root: ClaimedIntervalNode | null,
  start: number
): ClaimedIntervalNode | null {
  if (root === null) return null;
  if (start < root.start) {
    root.left = deleteIntervalNode(root.left, start);
    return rebalanceIntervalNode(root);
  }
  if (start > root.start) {
    root.right = deleteIntervalNode(root.right, start);
    return rebalanceIntervalNode(root);
  }
  if (root.left === null) return root.right;
  if (root.right === null) return root.left;
  const successor = minIntervalNode(root.right);
  root.start = successor.start;
  root.end = successor.end;
  root.right = deleteIntervalNode(root.right, successor.start);
  return rebalanceIntervalNode(root);
}

function findLastIntervalStartAtMost(
  root: ClaimedIntervalNode | null,
  value: number
): ClaimedIntervalNode | null {
  let found: ClaimedIntervalNode | null = null;
  let node = root;
  while (node !== null) {
    if (node.start <= value) {
      found = node;
      node = node.right;
    } else {
      node = node.left;
    }
  }
  return found;
}

function findFirstIntervalStartAtLeast(
  root: ClaimedIntervalNode | null,
  value: number
): ClaimedIntervalNode | null {
  let found: ClaimedIntervalNode | null = null;
  let node = root;
  while (node !== null) {
    if (node.start >= value) {
      found = node;
      node = node.left;
    } else {
      node = node.right;
    }
  }
  return found;
}

function findFirstIntervalStartGreater(
  root: ClaimedIntervalNode | null,
  value: number
): ClaimedIntervalNode | null {
  let found: ClaimedIntervalNode | null = null;
  let node = root;
  while (node !== null) {
    if (node.start > value) {
      found = node;
      node = node.left;
    } else {
      node = node.right;
    }
  }
  return found;
}

/** Inserts `[start, end)`, merging any overlapping or adjacent claimed intervals. */
function addClaimedInterval(
  root: ClaimedIntervalNode | null,
  start: number,
  end: number
): ClaimedIntervalNode | null {
  if (end <= start) return root;
  let mergedStart = start;
  let mergedEnd = end;
  const predecessor = findLastIntervalStartAtMost(root, mergedStart);
  if (predecessor !== null && predecessor.end >= mergedStart) {
    mergedStart = Math.min(mergedStart, predecessor.start);
    mergedEnd = Math.max(mergedEnd, predecessor.end);
    root = deleteIntervalNode(root, predecessor.start);
  }
  let next = findFirstIntervalStartAtLeast(root, mergedStart);
  while (next !== null && next.start <= mergedEnd) {
    mergedEnd = Math.max(mergedEnd, next.end);
    root = deleteIntervalNode(root, next.start);
    next = findFirstIntervalStartAtLeast(root, mergedStart);
  }
  return insertIntervalNode(root, {
    start: mergedStart,
    end: mergedEnd,
    left: null,
    right: null,
    height: 1,
    totalLen: mergedEnd - mergedStart,
  });
}

/** `F_S(x) = x + measure(S ∩ [x, ∞))` in O(log N). */
function effectiveBaseline(root: ClaimedIntervalNode | null, initialBaseline: number): number {
  let before = 0;
  let node = root;
  while (node !== null) {
    if (initialBaseline <= node.start) {
      node = node.left;
      continue;
    }
    before += intervalTotalLen(node.left);
    if (initialBaseline < node.end) {
      before += initialBaseline - node.start;
      break;
    }
    before += node.end - node.start;
    node = node.right;
  }
  return initialBaseline + intervalTotalLen(root) - before;
}

/**
 * Claims `consumed` units of unclaimed space starting from `initialBaseline` by advancing through
 * gaps in S, then inserts the bridged span. Each visited interval is merged away, so the total
 * work across all claims is O(N log N).
 */
function claimUsage(
  root: ClaimedIntervalNode | null,
  initialBaseline: number,
  consumed: number
): ClaimedIntervalNode | null {
  if (consumed <= 0) return root;
  let remaining = consumed;
  let cursor = initialBaseline;
  while (remaining > 0) {
    const containing = findLastIntervalStartAtMost(root, cursor);
    if (containing !== null && containing.end > cursor) {
      cursor = containing.end;
    }
    const next = findFirstIntervalStartGreater(root, cursor);
    if (next === null) {
      cursor += remaining;
      remaining = 0;
      break;
    }
    const gap = next.start - cursor;
    if (remaining <= gap) {
      cursor += remaining;
      remaining = 0;
      break;
    }
    remaining -= gap;
    cursor = next.end;
  }
  return addClaimedInterval(root, initialBaseline, cursor);
}

function lotConsumption(
  root: ClaimedIntervalNode | null,
  transaction: ExpiringTransaction,
  initialBaseline: number,
  microdollarsUsed: number
): { consumed: number; exposure: number } {
  const baseline = effectiveBaseline(root, initialBaseline);
  const exposure = lotExposure(transaction);
  const usageEnd = Math.min(baseline + exposure, microdollarsUsed);
  const consumed = Math.max(0, usageEnd - baseline);
  return { consumed, exposure };
}

export function computeCreditLotAllocations<T extends ExpiringTransaction>(
  transactions: T[],
  entity: EntityForExpiration
) {
  const sorted = sortCreditLots(transactions);
  let root: ClaimedIntervalNode | null = null;
  return sorted.map(({ transaction }) => {
    const initialBaseline = transaction.expiration_baseline_microdollars_used ?? 0;
    const { consumed, exposure } = lotConsumption(
      root,
      transaction,
      initialBaseline,
      entity.microdollars_used
    );
    if (consumed > 0) root = claimUsage(root, initialBaseline, consumed);
    return {
      transaction,
      consumed_microdollars: consumed,
      remaining_microdollars: exposure - consumed,
    };
  });
}

/**
 * The actor id stored in `credit_transactions.kilo_user_id` on the expiration rows of an
 * organization. The column is non-null and an organization has no user id, so an organization
 * expiration records this placeholder instead. Callers must use it for an organization, and must
 * never pass an organization or member id.
 */
export const ORGANIZATION_CREDIT_ACTOR = 'system';

/**
 * Computes the expiration rows for one owner's credit lots.
 *
 * `kiloUserId` is written to `credit_transactions.kilo_user_id` on every new `credits_expired`
 * row. For a user owner, pass the user id. For an organization owner, pass
 * `ORGANIZATION_CREDIT_ACTOR`; an organization or member id would change what the stored rows
 * record.
 */
export function computeExpiration(
  transactions: ExpiringTransaction[],
  entity: EntityForExpiration,
  now: Date,
  kiloUserId: string
): ExpirationResult {
  const newBaselines = new Map<CreditTransaction['id'], number>();
  const newTransactions: (typeof credit_transactions.$inferInsert)[] = [];
  const sorted = sortCreditLots(transactions);
  const nowMs = now.getTime();
  let root: ClaimedIntervalNode | null = null;
  let index = 0;
  for (; index < sorted.length; index++) {
    const lot = sorted[index];
    if (lot.expiryDate === null || lot.expiryMs > nowMs) break;
    const transaction = lot.transaction;
    const initialBaseline = transaction.expiration_baseline_microdollars_used ?? 0;
    const baseline = effectiveBaseline(root, initialBaseline);
    if (baseline > initialBaseline) newBaselines.set(transaction.id, baseline);
    const exposure = lotExposure(transaction);
    const usageEnd = Math.min(baseline + exposure, entity.microdollars_used);
    const consumed = Math.max(0, usageEnd - baseline);
    if (consumed > 0) root = claimUsage(root, initialBaseline, consumed);
    const expired = exposure - consumed;
    // A zero amount is still a deliberate processed marker, not dead weight: the
    // loader's lateral exclusion matches any credits_expired / orb_credit_expired /
    // orb_credit_voided row for the original transaction regardless of amount, and
    // expiredIds feeds earliestUnexpiredExpiry. Dropping the zero row would let the
    // next reconcile re-expire the same lot.
    newTransactions.push({
      kilo_user_id: kiloUserId,
      amount_microdollars: expired === 0 ? 0 : -expired,
      credit_category: 'credits_expired',
      original_transaction_id: transaction.id,
      description: `Expired: ${transaction.description ?? ''}`,
      is_free: transaction.is_free,
      created_at: lot.expiryDate,
      original_baseline_microdollars_used: entity.microdollars_used,
      paid_credit_policy: transaction.paid_credit_policy,
      credit_source: transaction.credit_source,
    });
  }
  for (; index < sorted.length; index++) {
    const lot = sorted[index];
    const initialBaseline = lot.transaction.expiration_baseline_microdollars_used ?? 0;
    const baseline = effectiveBaseline(root, initialBaseline);
    if (baseline > initialBaseline) newBaselines.set(lot.transaction.id, baseline);
  }
  return { newTransactions, newBaselines };
}
export type CreditOwner = { type: 'user' | 'organization'; id: string };

type OwnerColumns = { organization_id: AnyPgColumn; kilo_user_id: AnyPgColumn };
type CreditOwnerRow = Pick<CreditTransaction, 'organization_id' | 'kilo_user_id'>;

export function creditOwnerOf(row: CreditOwnerRow): CreditOwner {
  return row.organization_id != null
    ? { type: 'organization', id: row.organization_id }
    : { type: 'user', id: row.kilo_user_id };
}

export function creditOwnerCondition(
  owner: CreditOwner | OwnerColumns,
  target: OwnerColumns = creditTransactionsTable
) {
  if ('type' in owner) {
    return owner.type === 'organization'
      ? eq(target.organization_id, owner.id)
      : and(eq(target.kilo_user_id, owner.id), isNull(target.organization_id));
  }
  return or(
    and(isNotNull(target.organization_id), eq(owner.organization_id, target.organization_id)),
    and(
      isNull(target.organization_id),
      isNull(owner.organization_id),
      eq(owner.kilo_user_id, target.kilo_user_id)
    )
  );
}

type CreditLotQueryable = Pick<DrizzleTransaction, 'select'>;

function openCreditLotClosures(owner: CreditOwner, fromDb: CreditLotQueryable) {
  const closures = alias(creditTransactionsTable, 'closures');
  const ownerColumn = owner.type === 'user' ? 'kilo_user_id' : 'organization_id';
  return fromDb
    .select({
      original_transaction_id: closures.original_transaction_id,
      owner: closures[ownerColumn],
      credit_category: closures.credit_category,
    })
    .from(closures)
    .where(eq(closures.original_transaction_id, creditTransactionsTable.id))
    .limit(1)
    .as('closed_credit_lots');
}

function openCreditLotsQuery(
  owner: CreditOwner,
  fromDb: CreditLotQueryable,
  expiryCondition: SQL,
  {
    closed = openCreditLotClosures(owner, fromDb),
    matchClosureOwner = true,
  }: {
    closed?: ReturnType<typeof openCreditLotClosures>;
    matchClosureOwner?: boolean;
  } = {}
) {
  return fromDb
    .select(expiringTransactionColumns)
    .from(creditTransactionsTable)
    .leftJoinLateral(
      closed,
      and(
        matchClosureOwner ? eq(closed.owner, owner.id) : undefined,
        inArray(closed.credit_category, [...CREDIT_EXPIRATION_CLOSURE_CATEGORIES])
      )
    )
    .where(
      and(
        creditOwnerCondition(owner),
        sql`${creditTransactionsTable.amount_microdollars} > 0`,
        expiryCondition,
        isNull(closed.original_transaction_id)
      )
    );
}

/**
 * Loads open positive credit grant rows for one owner. The owner column and
 * expiry_date predicates match the partial positive-expiry indexes, and the
 * lateral `LIMIT 1` closure lookup keeps the global unique-link lookup on
 * `original_transaction_id` per outer row.
 */
export function loadOpenCreditTransactions(
  owner: CreditOwner,
  fromDb: CreditLotQueryable,
  expiryCondition: SQL = isNotNull(creditTransactionsTable.expiry_date)
): Promise<ExpiringTransaction[]> {
  return openCreditLotsQuery(owner, fromDb, expiryCondition);
}
export type CreditExpirationOwnerState = OrganizationForExpiration;

export async function reconcileCreditExpirationsInTransaction(
  owner: CreditOwner,
  tx: DrizzleTransaction,
  now = new Date(),
  options?: { onlyIfDue?: boolean }
): Promise<CreditExpirationOwnerState> {
  const table = owner.type === 'user' ? kilocode_users : organizations;
  const [entity] = await tx
    .select({
      id: table.id,
      microdollars_used: table.microdollars_used,
      total_microdollars_acquired: table.total_microdollars_acquired,
      next_credit_expiration_at: table.next_credit_expiration_at,
    })
    .from(table)
    .where(eq(table.id, owner.id))
    .for('no key update');
  if (!entity) throw new Error(`Credit owner not found: ${owner.type}:${owner.id}`);
  if (
    options?.onlyIfDue &&
    (entity.next_credit_expiration_at === null || new Date(entity.next_credit_expiration_at) > now)
  ) {
    return entity;
  }
  // Load never-expiring lots only when a lot is due: they matter only for
  // baseline propagation from usage claimed by due lots, and loading them on
  // every not-due scan would pull each owner's full positive history. The
  // literal amount predicate matches the partial positive-expiry indexes.
  // Reconcile matches closures by `original_transaction_id` regardless of the closure's owner
  // column. The unique link index means any closure row already closed the lot; matching only the
  // owner would reopen legacy mismatched closures (for example an organization expiration without
  // `organization_id`) and emit a duplicate closing row that violates that index.
  const closed = openCreditLotClosures(owner, tx);
  const expiringLots = await openCreditLotsQuery(
    owner,
    tx,
    isNotNull(creditTransactionsTable.expiry_date),
    { closed, matchClosureOwner: false }
  );
  const somethingDue = expiringLots.some(
    lot => lot.expiry_date !== null && new Date(lot.expiry_date) <= now
  );
  const transactions = somethingDue
    ? [
        ...expiringLots,
        ...(await openCreditLotsQuery(owner, tx, isNull(creditTransactionsTable.expiry_date), {
          closed,
          matchClosureOwner: false,
        })),
      ]
    : expiringLots;
  const result = computeExpiration(
    transactions,
    entity,
    now,
    owner.type === 'user' ? owner.id : ORGANIZATION_CREDIT_ACTOR
  );
  const expiredIds = new Set(
    result.newTransactions.map(transaction => transaction.original_transaction_id)
  );
  const nextExpiration = earliestUnexpiredExpiry(transactions, expiredIds);
  const adjustment = result.newTransactions.reduce(
    (sum, transaction) => sum + (transaction.amount_microdollars ?? 0),
    0
  );
  const state = {
    ...entity,
    total_microdollars_acquired: entity.total_microdollars_acquired + adjustment,
    next_credit_expiration_at: nextExpiration,
  };
  for (let offset = 0; offset < result.newTransactions.length; offset += 1000) {
    await tx.insert(creditTransactionsTable).values(
      result.newTransactions.slice(offset, offset + 1000).map(transaction => ({
        ...transaction,
        ...(owner.type === 'organization' ? { organization_id: owner.id } : {}),
      }))
    );
  }
  if (result.newBaselines.size > 0) {
    const updates = [...result.newBaselines].map(([id, baseline]) => ({ id, baseline }));
    await tx.execute(sql`
      UPDATE ${creditTransactionsTable} AS credit_transaction
      SET expiration_baseline_microdollars_used = update_values.baseline
      FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS update_values(
        id uuid,
        baseline bigint
      )
      WHERE credit_transaction.id = update_values.id
    `);
  }
  if (result.newTransactions.length > 0 || entity.next_credit_expiration_at !== nextExpiration) {
    if (owner.type === 'user') {
      await tx
        .update(kilocode_users)
        .set({
          total_microdollars_acquired: state.total_microdollars_acquired,
          next_credit_expiration_at: nextExpiration,
        })
        .where(eq(kilocode_users.id, owner.id));
    } else {
      await tx
        .update(organizations)
        .set({
          total_microdollars_acquired: state.total_microdollars_acquired,
          microdollars_balance: sql`${organizations.microdollars_balance} + ${adjustment}`,
          next_credit_expiration_at: nextExpiration,
        })
        .where(eq(organizations.id, owner.id));
    }
  }
  return state;
}
