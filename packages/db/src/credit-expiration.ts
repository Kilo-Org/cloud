import type { credit_transactions, CreditTransaction } from './schema';
import {
  credit_transactions as creditTransactionsTable,
  kilocode_users,
  organizations,
} from './schema';
import type { WorkerDb } from './client';
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  notExists,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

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
  const closures = alias(creditTransactionsTable, 'processed_expiration');
  // LIMIT preserves the global unique-link lookup before category matching.
  const expiredCredits = tx
    .select({
      original_transaction_id: closures.original_transaction_id,
      credit_category: closures.credit_category,
    })
    .from(closures)
    .where(eq(closures.original_transaction_id, creditTransactionsTable.id))
    .limit(1)
    .as('expired_credits');
  const ownerCondition =
    owner.type === 'user'
      ? and(
          eq(creditTransactionsTable.kilo_user_id, owner.id),
          isNull(creditTransactionsTable.organization_id)
        )
      : eq(creditTransactionsTable.organization_id, owner.id);
  // Load never-expiring lots only when a lot is due: they matter only for
  // baseline propagation from usage claimed by due lots, and loading them on
  // every not-due scan would pull each owner's full positive history. The
  // literal amount predicate matches the partial positive-expiry indexes.
  const loadOpenLots = (expiryCondition: SQL) =>
    tx
      .select(expiringTransactionColumns)
      .from(creditTransactionsTable)
      .leftJoinLateral(
        expiredCredits,
        inArray(expiredCredits.credit_category, [...CREDIT_EXPIRATION_CLOSURE_CATEGORIES])
      )
      .where(
        and(
          ownerCondition,
          sql`${creditTransactionsTable.amount_microdollars} > 0`,
          expiryCondition,
          isNull(expiredCredits.original_transaction_id)
        )
      );
  const expiringLots = await loadOpenLots(isNotNull(creditTransactionsTable.expiry_date));
  const somethingDue = expiringLots.some(
    lot => lot.expiry_date !== null && new Date(lot.expiry_date) <= now
  );
  const transactions = somethingDue
    ? [...expiringLots, ...(await loadOpenLots(isNull(creditTransactionsTable.expiry_date)))]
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

export type CreditExpirationOwnerUpdate = {
  id: string;
  total_microdollars_acquired: number;
  next_credit_expiration_at: string | null;
};

export type CreditExpirationBatchPlan = {
  states: Map<string, CreditExpirationOwnerState>;
  ownerUpdates: CreditExpirationOwnerUpdate[];
};

export async function updateUserCreditBalancesAndExpirationsInTransaction(
  tx: DrizzleTransaction,
  updates: CreditExpirationOwnerUpdate[]
): Promise<void> {
  if (updates.length === 0) return;
  await tx.execute(sql`
    UPDATE ${kilocode_users} AS user_account
    SET
      total_microdollars_acquired = update_values.total_microdollars_acquired,
      next_credit_expiration_at = update_values.next_credit_expiration_at,
      updated_at = now()
    FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS update_values(
      id text,
      total_microdollars_acquired bigint,
      next_credit_expiration_at timestamptz
    )
    WHERE user_account.id = update_values.id
  `);
}

/**
 * Computes due credit expirations for many users in one transaction. Users are
 * locked in deterministic id order, lots are loaded set-wise, and expiration
 * rows plus baseline shifts are written in batches. Owner balance and
 * expiration-pointer updates are returned for the caller so a surrounding flow
 * can persist them together with its own changes in a single batch.
 */
export async function prepareUserCreditExpirationsBatchInTransaction(
  userIds: string[],
  tx: DrizzleTransaction,
  now = new Date()
): Promise<CreditExpirationBatchPlan> {
  const states = new Map<string, CreditExpirationOwnerState>();
  const ownerUpdates: CreditExpirationOwnerUpdate[] = [];
  const uniqueIds = [...new Set(userIds)].sort();
  if (uniqueIds.length === 0) return { states, ownerUpdates };

  const entities = await tx
    .select({
      id: kilocode_users.id,
      microdollars_used: kilocode_users.microdollars_used,
      total_microdollars_acquired: kilocode_users.total_microdollars_acquired,
      next_credit_expiration_at: kilocode_users.next_credit_expiration_at,
    })
    .from(kilocode_users)
    .where(inArray(kilocode_users.id, uniqueIds))
    .orderBy(asc(kilocode_users.id))
    .for('no key update');
  const entityById = new Map(entities.map(entity => [entity.id, entity]));
  for (const id of uniqueIds) {
    if (!entityById.has(id)) throw new Error(`Credit owner not found: user:${id}`);
  }

  const closures = alias(creditTransactionsTable, 'processed_expiration_batch');
  const openLot = notExists(
    tx
      .select({ id: closures.id })
      .from(closures)
      .where(
        and(
          eq(closures.original_transaction_id, creditTransactionsTable.id),
          inArray(closures.credit_category, [...CREDIT_EXPIRATION_CLOSURE_CATEGORIES])
        )
      )
  );
  type UserCreditLot = ExpiringTransaction & { kilo_user_id: string };
  const loadLots = async (
    ids: string[],
    expiryCondition: SQL | undefined
  ): Promise<UserCreditLot[]> => {
    if (ids.length === 0) return [];
    return await tx
      .select({
        ...expiringTransactionColumns,
        kilo_user_id: creditTransactionsTable.kilo_user_id,
      })
      .from(creditTransactionsTable)
      .where(
        and(
          inArray(creditTransactionsTable.kilo_user_id, ids),
          isNull(creditTransactionsTable.organization_id),
          sql`${creditTransactionsTable.amount_microdollars} > 0`,
          expiryCondition,
          openLot
        )
      );
  };

  const expiringLots = await loadLots(uniqueIds, isNotNull(creditTransactionsTable.expiry_date));
  const dueUserIds = [
    ...new Set(
      expiringLots
        .filter(lot => lot.expiry_date !== null && new Date(lot.expiry_date) <= now)
        .map(lot => lot.kilo_user_id)
    ),
  ];
  const neverExpiringLots = await loadLots(dueUserIds, isNull(creditTransactionsTable.expiry_date));

  const lotsByUser = new Map<string, ExpiringTransaction[]>();
  for (const lot of [...expiringLots, ...neverExpiringLots]) {
    const lots = lotsByUser.get(lot.kilo_user_id);
    if (lots) lots.push(lot);
    else lotsByUser.set(lot.kilo_user_id, [lot]);
  }

  const expirationRows: (typeof credit_transactions.$inferInsert)[] = [];
  const baselineUpdates: { id: string; baseline: number }[] = [];

  for (const id of uniqueIds) {
    const entity = entityById.get(id);
    if (!entity) continue;
    const transactions = lotsByUser.get(id) ?? [];
    const result = computeExpiration(transactions, entity, now, id);
    const expiredIds = new Set(
      result.newTransactions.map(transaction => transaction.original_transaction_id)
    );
    const nextExpiration = earliestUnexpiredExpiry(transactions, expiredIds);
    const adjustment = result.newTransactions.reduce(
      (sum, transaction) => sum + (transaction.amount_microdollars ?? 0),
      0
    );
    const state: CreditExpirationOwnerState = {
      ...entity,
      total_microdollars_acquired: entity.total_microdollars_acquired + adjustment,
      next_credit_expiration_at: nextExpiration,
    };
    states.set(id, state);
    expirationRows.push(...result.newTransactions);
    for (const [transactionId, baseline] of result.newBaselines) {
      baselineUpdates.push({ id: transactionId, baseline });
    }
    if (result.newTransactions.length > 0 || entity.next_credit_expiration_at !== nextExpiration) {
      ownerUpdates.push({
        id,
        total_microdollars_acquired: state.total_microdollars_acquired,
        next_credit_expiration_at: nextExpiration,
      });
    }
  }

  for (let offset = 0; offset < expirationRows.length; offset += 1000) {
    await tx.insert(creditTransactionsTable).values(expirationRows.slice(offset, offset + 1000));
  }
  if (baselineUpdates.length > 0) {
    await tx.execute(sql`
      UPDATE ${creditTransactionsTable} AS credit_transaction
      SET expiration_baseline_microdollars_used = update_values.baseline
      FROM jsonb_to_recordset(${JSON.stringify(baselineUpdates)}::jsonb) AS update_values(
        id uuid,
        baseline bigint
      )
      WHERE credit_transaction.id = update_values.id
    `);
  }

  return { states, ownerUpdates };
}

/**
 * Reconciles due credit expirations for many users in one transaction. Users are
 * locked in deterministic id order, lots are loaded set-wise, and expiration
 * rows, baseline shifts, and owner pointer updates are written in batches.
 */
export async function reconcileUserCreditExpirationsBatchInTransaction(
  userIds: string[],
  tx: DrizzleTransaction,
  now = new Date()
): Promise<Map<string, CreditExpirationOwnerState>> {
  const plan = await prepareUserCreditExpirationsBatchInTransaction(userIds, tx, now);
  await updateUserCreditBalancesAndExpirationsInTransaction(tx, plan.ownerUpdates);
  return plan.states;
}
