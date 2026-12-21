import {
  credit_transactions,
  kilocode_users,
  organizations,
  type CreditTransaction,
} from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  computeCreditLotAllocations,
  computeExpiration,
  earliestUnexpiredExpiry,
  ORGANIZATION_CREDIT_ACTOR,
  reconcileCreditExpirationsInTransaction,
  type CreditExpirationOwnerState,
  type CreditOwner,
  type ExpiringTransaction,
} from '@kilocode/db/credit-expiration';
import {
  outstandingRefundDebts,
  refundDebtAllocationCategory,
} from '@kilocode/db/credit-refund-repayments';
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notExists,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

type OwnerState = CreditExpirationOwnerState;
type AdjustmentResult = {
  wasInserted: boolean;
  creditTransactionId: string;
  amountMicrodollars: number;
};

function ownerFilter(owner: CreditOwner) {
  return owner.type === 'organization'
    ? eq(credit_transactions.organization_id, owner.id)
    : and(
        eq(credit_transactions.kilo_user_id, owner.id),
        isNull(credit_transactions.organization_id)
      );
}

const EXPIRATION_CLOSURE_CATEGORIES = [
  'credits_expired',
  'orb_credit_expired',
  'orb_credit_voided',
] as const;

const expirationLotColumns = {
  id: credit_transactions.id,
  amount_microdollars: credit_transactions.amount_microdollars,
  expiration_baseline_microdollars_used: credit_transactions.expiration_baseline_microdollars_used,
  consumed_microdollars: credit_transactions.consumed_microdollars,
  retired_microdollars: credit_transactions.retired_microdollars,
  paid_credit_policy: credit_transactions.paid_credit_policy,
  credit_source: credit_transactions.credit_source,
  expiry_date: credit_transactions.expiry_date,
  description: credit_transactions.description,
  is_free: credit_transactions.is_free,
};

function ownerKey(owner: CreditOwner) {
  const id = owner.type === 'organization' ? owner.id.toLowerCase() : owner.id;
  return `${owner.type}:${id}`;
}

export async function lockCreditOwners(
  tx: DrizzleTransaction,
  owners: CreditOwner[],
  now = new Date()
): Promise<Map<string, OwnerState>> {
  const uniqueOwners = [...new Map(owners.map(owner => [ownerKey(owner), owner])).values()];
  const organizationIds = uniqueOwners
    .filter(owner => owner.type === 'organization')
    .map(owner => owner.id.toLowerCase())
    .sort();
  const userIds = uniqueOwners
    .filter(owner => owner.type === 'user')
    .map(owner => owner.id)
    .sort();

  // Lock in canonical order: organizations by id ASC, then users by id ASC.
  const organizationEntities =
    organizationIds.length === 0
      ? []
      : await tx
          .select({
            id: organizations.id,
            microdollars_used: organizations.microdollars_used,
            total_microdollars_acquired: organizations.total_microdollars_acquired,
            next_credit_expiration_at: organizations.next_credit_expiration_at,
          })
          .from(organizations)
          .where(inArray(organizations.id, organizationIds))
          .orderBy(asc(organizations.id))
          .for('no key update');
  const userEntities =
    userIds.length === 0
      ? []
      : await tx
          .select({
            id: kilocode_users.id,
            microdollars_used: kilocode_users.microdollars_used,
            total_microdollars_acquired: kilocode_users.total_microdollars_acquired,
            next_credit_expiration_at: kilocode_users.next_credit_expiration_at,
          })
          .from(kilocode_users)
          .where(inArray(kilocode_users.id, userIds))
          .orderBy(asc(kilocode_users.id))
          .for('no key update');

  const entities = new Map<string, OwnerState>();
  for (const entity of organizationEntities) {
    entities.set(ownerKey({ type: 'organization', id: entity.id }), entity);
  }
  for (const entity of userEntities) {
    entities.set(ownerKey({ type: 'user', id: entity.id }), entity);
  }
  for (const owner of uniqueOwners) {
    if (!entities.has(ownerKey(owner))) {
      throw new Error(`Credit owner not found: ${owner.type}:${owner.id}`);
    }
  }

  const closureAlias = alias(credit_transactions, 'reconcile_expiration_closures');
  const openLot = notExists(
    tx
      .select({ id: closureAlias.id })
      .from(closureAlias)
      .where(
        and(
          eq(closureAlias.original_transaction_id, credit_transactions.id),
          inArray(closureAlias.credit_category, [...EXPIRATION_CLOSURE_CATEGORIES])
        )
      )
  );

  const expiringOrganizationLots =
    organizationIds.length === 0
      ? []
      : await tx
          .select({
            ...expirationLotColumns,
            organization_id: credit_transactions.organization_id,
          })
          .from(credit_transactions)
          .where(
            and(
              inArray(credit_transactions.organization_id, organizationIds),
              gt(credit_transactions.amount_microdollars, 0),
              isNotNull(credit_transactions.expiry_date),
              openLot
            )
          );
  const dueOrganizationIds = [
    ...new Set(
      expiringOrganizationLots
        .filter(lot => lot.expiry_date !== null && new Date(lot.expiry_date) <= now)
        .map(lot => lot.organization_id)
        .filter((id): id is string => id !== null)
    ),
  ];
  const organizationLots = [
    ...expiringOrganizationLots,
    ...(dueOrganizationIds.length === 0
      ? []
      : await tx
          .select({
            ...expirationLotColumns,
            organization_id: credit_transactions.organization_id,
          })
          .from(credit_transactions)
          .where(
            and(
              inArray(credit_transactions.organization_id, dueOrganizationIds),
              gt(credit_transactions.amount_microdollars, 0),
              isNull(credit_transactions.expiry_date),
              openLot
            )
          )),
  ];
  const expiringUserLots =
    userIds.length === 0
      ? []
      : await tx
          .select({
            ...expirationLotColumns,
            kilo_user_id: credit_transactions.kilo_user_id,
          })
          .from(credit_transactions)
          .where(
            and(
              inArray(credit_transactions.kilo_user_id, userIds),
              isNull(credit_transactions.organization_id),
              gt(credit_transactions.amount_microdollars, 0),
              isNotNull(credit_transactions.expiry_date),
              openLot
            )
          );
  const dueUserIds = [
    ...new Set(
      expiringUserLots
        .filter(lot => lot.expiry_date !== null && new Date(lot.expiry_date) <= now)
        .map(lot => lot.kilo_user_id)
    ),
  ];
  const userLots = [
    ...expiringUserLots,
    ...(dueUserIds.length === 0
      ? []
      : await tx
          .select({
            ...expirationLotColumns,
            kilo_user_id: credit_transactions.kilo_user_id,
          })
          .from(credit_transactions)
          .where(
            and(
              inArray(credit_transactions.kilo_user_id, dueUserIds),
              isNull(credit_transactions.organization_id),
              gt(credit_transactions.amount_microdollars, 0),
              isNull(credit_transactions.expiry_date),
              openLot
            )
          )),
  ];

  const lotsByOwner = new Map<string, ExpiringTransaction[]>();
  for (const lot of organizationLots) {
    if (!lot.organization_id) continue;
    const key = ownerKey({ type: 'organization', id: lot.organization_id });
    const lots = lotsByOwner.get(key);
    if (lots) lots.push(lot);
    else lotsByOwner.set(key, [lot]);
  }
  for (const lot of userLots) {
    const key = ownerKey({ type: 'user', id: lot.kilo_user_id });
    const lots = lotsByOwner.get(key);
    if (lots) lots.push(lot);
    else lotsByOwner.set(key, [lot]);
  }

  const states = new Map<string, OwnerState>();
  const organizationUpdates: {
    id: string;
    total_microdollars_acquired: number;
    next_credit_expiration_at: string | null;
    adjustment: number;
  }[] = [];
  const userUpdates: {
    id: string;
    total_microdollars_acquired: number;
    next_credit_expiration_at: string | null;
  }[] = [];
  const baselineUpdates: { id: string; baseline: number }[] = [];
  const expirationRows: (typeof credit_transactions.$inferInsert)[] = [];

  for (const owner of uniqueOwners) {
    const key = ownerKey(owner);
    const entity = entities.get(key);
    if (!entity) continue;
    const transactions = lotsByOwner.get(key) ?? [];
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
    const state: OwnerState = {
      ...entity,
      total_microdollars_acquired: entity.total_microdollars_acquired + adjustment,
      next_credit_expiration_at: nextExpiration,
    };
    states.set(key, state);

    for (const transaction of result.newTransactions) {
      expirationRows.push({
        ...transaction,
        ...(owner.type === 'organization' ? { organization_id: entity.id } : {}),
      });
    }
    for (const [id, baseline] of result.newBaselines) {
      baselineUpdates.push({ id, baseline });
    }
    if (result.newTransactions.length > 0 || entity.next_credit_expiration_at !== nextExpiration) {
      if (owner.type === 'organization') {
        organizationUpdates.push({
          id: entity.id,
          total_microdollars_acquired: state.total_microdollars_acquired,
          next_credit_expiration_at: nextExpiration,
          adjustment,
        });
      } else {
        userUpdates.push({
          id: entity.id,
          total_microdollars_acquired: state.total_microdollars_acquired,
          next_credit_expiration_at: nextExpiration,
        });
      }
    }
  }

  for (let offset = 0; offset < expirationRows.length; offset += 1000) {
    await tx.insert(credit_transactions).values(expirationRows.slice(offset, offset + 1000));
  }
  if (baselineUpdates.length > 0) {
    await tx.execute(sql`
      UPDATE ${credit_transactions} AS credit_transaction
      SET expiration_baseline_microdollars_used = update_values.baseline
      FROM jsonb_to_recordset(${JSON.stringify(baselineUpdates)}::jsonb) AS update_values(
        id uuid,
        baseline bigint
      )
      WHERE credit_transaction.id = update_values.id
    `);
  }
  if (organizationUpdates.length > 0) {
    await tx.execute(sql`
      UPDATE ${organizations} AS organization
      SET
        total_microdollars_acquired = update_values.total_microdollars_acquired,
        microdollars_balance = organization.microdollars_balance + update_values.adjustment,
        next_credit_expiration_at = update_values.next_credit_expiration_at,
        updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(organizationUpdates)}::jsonb) AS update_values(
        id uuid,
        total_microdollars_acquired bigint,
        next_credit_expiration_at timestamptz,
        adjustment bigint
      )
      WHERE organization.id = update_values.id
    `);
  }
  if (userUpdates.length > 0) {
    await tx.execute(sql`
      UPDATE ${kilocode_users} AS user_account
      SET
        total_microdollars_acquired = update_values.total_microdollars_acquired,
        next_credit_expiration_at = update_values.next_credit_expiration_at,
        updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(userUpdates)}::jsonb) AS update_values(
        id text,
        total_microdollars_acquired bigint,
        next_credit_expiration_at timestamptz
      )
      WHERE user_account.id = update_values.id
    `);
  }
  return states;
}

async function normalizeCreditLots(tx: DrizzleTransaction, owner: CreditOwner, state: OwnerState) {
  const closures = alias(credit_transactions, 'adjustment_expiration_closures');
  const lots = await tx
    .select()
    .from(credit_transactions)
    .where(
      and(
        ownerFilter(owner),
        gt(credit_transactions.amount_microdollars, 0),
        sql`${credit_transactions.paid_credit_policy} IS DISTINCT FROM 'settlement'`,
        notExists(
          tx
            .select({ id: closures.id })
            .from(closures)
            .where(
              and(
                eq(closures.original_transaction_id, credit_transactions.id),
                inArray(closures.credit_category, [
                  'credits_expired',
                  'orb_credit_expired',
                  'orb_credit_voided',
                ])
              )
            )
        )
      )
    );
  const allocations = computeCreditLotAllocations(lots, state);
  const updates = allocations.flatMap(allocation => {
    const consumed =
      (allocation.transaction.consumed_microdollars ?? 0) + allocation.consumed_microdollars;
    if (
      allocation.transaction.consumed_microdollars === consumed &&
      allocation.transaction.expiration_baseline_microdollars_used === state.microdollars_used
    ) {
      return [];
    }
    return [
      {
        id: allocation.transaction.id,
        consumed,
        baseline: state.microdollars_used,
      },
    ];
  });
  if (updates.length > 0) {
    await tx.execute(sql`
      UPDATE ${credit_transactions} AS credit_transaction
      SET consumed_microdollars = update_values.consumed,
          expiration_baseline_microdollars_used = update_values.baseline
      FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS update_values(
        id uuid,
        consumed bigint,
        baseline bigint
      )
      WHERE credit_transaction.id = update_values.id
    `);
  }
  return allocations;
}

async function moveBalance(tx: DrizzleTransaction, owner: CreditOwner, amount: number) {
  if (owner.type === 'user') {
    await tx
      .update(kilocode_users)
      .set({
        total_microdollars_acquired: sql`${kilocode_users.total_microdollars_acquired} + ${amount}`,
      })
      .where(eq(kilocode_users.id, owner.id));
  } else {
    await tx
      .update(organizations)
      .set({
        total_microdollars_acquired: sql`${organizations.total_microdollars_acquired} + ${amount}`,
        microdollars_balance: sql`${organizations.microdollars_balance} + ${amount}`,
      })
      .where(eq(organizations.id, owner.id));
  }
}

async function refreshExpirationPointer(tx: DrizzleTransaction, owner: CreditOwner) {
  const closures = alias(credit_transactions, 'adjustment_pointer_closures');
  const [next] = await tx
    .select({ expiry_date: credit_transactions.expiry_date })
    .from(credit_transactions)
    .where(
      and(
        ownerFilter(owner),
        gt(credit_transactions.amount_microdollars, 0),
        sql`${credit_transactions.amount_microdollars} > ${credit_transactions.retired_microdollars} + ${credit_transactions.consumed_microdollars}`,
        sql`${credit_transactions.expiry_date} IS NOT NULL`,
        notExists(
          tx
            .select({ id: closures.id })
            .from(closures)
            .where(eq(closures.original_transaction_id, credit_transactions.id))
        )
      )
    )
    .orderBy(asc(credit_transactions.expiry_date), asc(credit_transactions.id))
    .limit(1);
  if (owner.type === 'user') {
    await tx
      .update(kilocode_users)
      .set({ next_credit_expiration_at: next?.expiry_date ?? null })
      .where(eq(kilocode_users.id, owner.id));
  } else {
    await tx
      .update(organizations)
      .set({ next_credit_expiration_at: next?.expiry_date ?? null })
      .where(eq(organizations.id, owner.id));
  }
}

type LotProvenance = Pick<
  CreditTransaction,
  'paid_credit_policy' | 'credit_source' | 'expiry_date'
>;

function provenance(source: CreditTransaction): LotProvenance {
  return {
    paid_credit_policy: source.paid_credit_policy ?? (source.is_free ? null : 'legacy'),
    credit_source: source.credit_source,
    expiry_date: source.expiry_date,
  };
}

async function existingAdjustment(tx: DrizzleTransaction, owner: CreditOwner, category: string) {
  const [existing] = await tx
    .select()
    .from(credit_transactions)
    .where(and(ownerFilter(owner), eq(credit_transactions.credit_category, category)))
    .limit(1);
  return existing;
}

const CREDIT_TRANSACTION_INSERT_CHUNK_SIZE = 1000;

async function insertCreditTransactions(
  tx: DrizzleTransaction,
  rows: (typeof credit_transactions.$inferInsert)[]
) {
  for (let offset = 0; offset < rows.length; offset += CREDIT_TRANSACTION_INSERT_CHUNK_SIZE) {
    await tx
      .insert(credit_transactions)
      .values(rows.slice(offset, offset + CREDIT_TRANSACTION_INSERT_CHUNK_SIZE));
  }
}

async function updateRetiredMicrodollars(
  tx: DrizzleTransaction,
  retiredTotals: ReadonlyMap<string, number>
) {
  if (retiredTotals.size === 0) return;
  const updates = [...retiredTotals].map(([id, retired]) => ({ id, retired }));
  await tx.execute(sql`
    UPDATE ${credit_transactions} AS credit_transaction
    SET retired_microdollars = update_values.retired
    FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS update_values(
      id uuid,
      retired bigint
    )
    WHERE credit_transaction.id = update_values.id
  `);
}

type OutstandingRefundDebt = Awaited<ReturnType<typeof outstandingRefundDebts>>[number];

function transactionOwnerKey(row: Pick<CreditTransaction, 'kilo_user_id' | 'organization_id'>) {
  return row.organization_id
    ? ownerKey({ type: 'organization', id: row.organization_id })
    : ownerKey({ type: 'user', id: row.kilo_user_id });
}

async function outstandingRefundDebtsForOwners(
  tx: DrizzleTransaction,
  owners: CreditOwner[]
): Promise<Map<string, OutstandingRefundDebt[]>> {
  const uniqueOwners = [...new Map(owners.map(owner => [ownerKey(owner), owner])).values()];
  const organizationIds = uniqueOwners
    .filter(owner => owner.type === 'organization')
    .map(owner => owner.id.toLowerCase());
  const userIds = uniqueOwners.filter(owner => owner.type === 'user').map(owner => owner.id);

  const loadPartition = async (scope: SQL | undefined) => {
    const empty = {
      refunds: [] as CreditTransaction[],
      allocations: [] as CreditTransaction[],
      reversals: [] as {
        source_transaction_id: string | null;
        kilo_user_id: string;
        organization_id: string | null;
      }[],
    };
    if (!scope) return empty;
    const refunds = await tx
      .select()
      .from(credit_transactions)
      .where(
        and(
          scope,
          isNotNull(credit_transactions.refund_principal_microdollars),
          lte(credit_transactions.refund_principal_microdollars, 0),
          lte(credit_transactions.amount_microdollars, 0)
        )
      )
      .orderBy(asc(credit_transactions.created_at), asc(credit_transactions.id));
    if (refunds.length === 0) return { ...empty, refunds };
    const refundIds = refunds.map(refund => refund.id);
    const allocations = await tx
      .select()
      .from(credit_transactions)
      .where(
        and(
          scope,
          inArray(
            credit_transactions.credit_category,
            refunds.map(refund => refundDebtAllocationCategory(refund.id))
          )
        )
      );
    const reversals = await tx
      .select({
        source_transaction_id: credit_transactions.source_transaction_id,
        kilo_user_id: credit_transactions.kilo_user_id,
        organization_id: credit_transactions.organization_id,
      })
      .from(credit_transactions)
      .where(
        and(
          scope,
          isNotNull(credit_transactions.refund_principal_microdollars),
          gt(credit_transactions.refund_principal_microdollars, 0),
          inArray(credit_transactions.source_transaction_id, refundIds)
        )
      );
    return { refunds, allocations, reversals };
  };

  const organizationPartition = await loadPartition(
    organizationIds.length === 0
      ? undefined
      : and(
          inArray(credit_transactions.organization_id, organizationIds),
          isNotNull(credit_transactions.organization_id)
        )
  );
  const userPartition = await loadPartition(
    userIds.length === 0
      ? undefined
      : and(
          inArray(credit_transactions.kilo_user_id, userIds),
          isNull(credit_transactions.organization_id)
        )
  );
  const refunds = [...organizationPartition.refunds, ...userPartition.refunds];
  if (refunds.length === 0) return new Map();
  const allocations = [...organizationPartition.allocations, ...userPartition.allocations];
  const reversals = [...organizationPartition.reversals, ...userPartition.reversals];

  const allocationTotals = new Map<string, number>();
  for (const allocation of allocations) {
    if (!allocation.credit_category) continue;
    const key = `${transactionOwnerKey(allocation)}\n${allocation.credit_category}`;
    allocationTotals.set(
      key,
      (allocationTotals.get(key) ?? 0) +
        allocation.retired_microdollars +
        allocation.consumed_microdollars
    );
  }
  const restored = new Map<string, Set<string>>();
  for (const reversal of reversals) {
    if (!reversal.source_transaction_id) continue;
    const key = transactionOwnerKey(reversal);
    const restoredForOwner = restored.get(key) ?? new Set<string>();
    restoredForOwner.add(reversal.source_transaction_id);
    restored.set(key, restoredForOwner);
  }

  const debtsByOwner = new Map<string, OutstandingRefundDebt[]>();
  for (const refund of refunds) {
    const key = transactionOwnerKey(refund);
    if (restored.get(key)?.has(refund.id)) continue;
    const allocated =
      allocationTotals.get(`${key}\n${refundDebtAllocationCategory(refund.id)}`) ?? 0;
    const debt = {
      refund,
      amount: Math.max(0, -refund.amount_microdollars - refund.retired_microdollars - allocated),
    };
    const debts = debtsByOwner.get(key);
    if (debts) debts.push(debt);
    else debtsByOwner.set(key, [debt]);
  }
  return debtsByOwner;
}

export async function refundCreditTransaction(
  tx: DrizzleTransaction,
  params: {
    owner: CreditOwner;
    sourceTransactionId: string;
    amountMicrodollars: number;
    creditCategory: string;
    description: string;
    actorId?: string;
    now?: Date;
  }
): Promise<AdjustmentResult> {
  const now = params.now ?? new Date();
  const state = await reconcileCreditExpirationsInTransaction(params.owner, tx, now);
  const existing = await existingAdjustment(tx, params.owner, params.creditCategory);
  if (existing)
    return { wasInserted: false, creditTransactionId: existing.id, amountMicrodollars: 0 };
  const allocations = await normalizeCreditLots(tx, params.owner, state);
  const [source] = await tx
    .select()
    .from(credit_transactions)
    .where(and(ownerFilter(params.owner), eq(credit_transactions.id, params.sourceTransactionId)))
    .limit(1);
  if (!source || source.amount_microdollars <= 0)
    throw new Error('Credit source transaction not found');
  const [expiration] = await tx
    .select()
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.original_transaction_id, source.id),
        inArray(credit_transactions.credit_category, [
          'credits_expired',
          'orb_credit_expired',
          'orb_credit_voided',
        ])
      )
    )
    .limit(1);
  const requested = Math.max(
    0,
    Math.min(source.amount_microdollars, Math.round(params.amountMicrodollars))
  );
  const priorRefunds = await tx
    .select()
    .from(credit_transactions)
    .where(
      and(
        ownerFilter(params.owner),
        eq(credit_transactions.source_transaction_id, source.id),
        lt(credit_transactions.refund_principal_microdollars, 0)
      )
    );
  const reversals =
    priorRefunds.length === 0
      ? []
      : await tx
          .select({
            refundId: credit_transactions.source_transaction_id,
            createdAt: credit_transactions.created_at,
          })
          .from(credit_transactions)
          .where(
            and(
              ownerFilter(params.owner),
              inArray(
                credit_transactions.source_transaction_id,
                priorRefunds.map(refund => refund.id)
              ),
              gt(credit_transactions.refund_principal_microdollars, 0)
            )
          );
  const reversedAt = new Map(reversals.map(reversal => [reversal.refundId, reversal.createdAt]));
  // Expired principal offsets refunded principal once across all refunds of the lot. A refund
  // reversed after the deadline leaves its retirement unrestored, so it rejoins the expired pool.
  const unclaimedExpiredPrincipal = priorRefunds.reduce(
    (pool, refund) => {
      const reversal = reversedAt.get(refund.id);
      if (reversal === undefined) {
        return (
          pool -
          Math.max(0, refund.amount_microdollars - (refund.refund_principal_microdollars ?? 0))
        );
      }
      return source.expiry_date !== null && new Date(reversal) >= new Date(source.expiry_date)
        ? pool + refund.retired_microdollars
        : pool;
    },
    Math.max(0, -(expiration?.amount_microdollars ?? 0))
  );
  const amount = requested - Math.min(requested, Math.max(0, unclaimedExpiredPrincipal));
  const retirement = expiration
    ? 0
    : Math.min(
        requested,
        Math.max(
          0,
          source.amount_microdollars - source.retired_microdollars - source.consumed_microdollars
        )
      );
  const id = crypto.randomUUID();
  await tx.insert(credit_transactions).values({
    id,
    kilo_user_id: source.kilo_user_id,
    organization_id: source.organization_id,
    created_by_kilo_user_id: params.actorId,
    source_transaction_id: source.id,
    ...provenance(source),
    amount_microdollars: -amount,
    refund_principal_microdollars: -requested,
    retired_microdollars: retirement,
    consumed_microdollars: source.consumed_microdollars,
    is_free: source.is_free,
    credit_category: params.creditCategory,
    check_category_uniqueness: true,
    description: params.description,
    created_at: now.toISOString(),
    original_baseline_microdollars_used: state.microdollars_used,
  });
  const retiredUpdates = new Map<string, number>();
  if (retirement > 0) {
    retiredUpdates.set(source.id, source.retired_microdollars + retirement);
  }
  const repaymentRows: (typeof credit_transactions.$inferInsert)[] = [];
  let fundedSpent = Math.min(
    amount - retirement,
    Math.max(0, state.total_microdollars_acquired - state.microdollars_used - retirement)
  );
  for (const allocation of allocations) {
    if (allocation.transaction.id === source.id) continue;
    const retired = Math.min(fundedSpent, allocation.remaining_microdollars);
    if (retired <= 0) continue;
    const repaymentSource = allocation.transaction;
    retiredUpdates.set(repaymentSource.id, repaymentSource.retired_microdollars + retired);
    repaymentRows.push({
      kilo_user_id: source.kilo_user_id,
      organization_id: source.organization_id,
      source_transaction_id: repaymentSource.id,
      ...provenance(repaymentSource),
      amount_microdollars: 0,
      retired_microdollars: retired,
      is_free: true,
      credit_category: refundDebtAllocationCategory(id),
      description: 'Refund spent principal absorbed by available credits',
      created_at: now.toISOString(),
      original_baseline_microdollars_used: state.microdollars_used,
    });
    fundedSpent -= retired;
  }
  if (fundedSpent > 0) {
    repaymentRows.push({
      kilo_user_id: source.kilo_user_id,
      organization_id: source.organization_id,
      source_transaction_id: null,
      paid_credit_policy: 'legacy',
      credit_source: null,
      expiry_date: null,
      amount_microdollars: 0,
      retired_microdollars: fundedSpent,
      is_free: true,
      credit_category: refundDebtAllocationCategory(id),
      description: 'Refund spent principal absorbed by legacy balance',
      created_at: now.toISOString(),
      original_baseline_microdollars_used: state.microdollars_used,
    });
  }
  await updateRetiredMicrodollars(tx, retiredUpdates);
  await insertCreditTransactions(tx, repaymentRows);
  await moveBalance(tx, params.owner, -amount);
  await refreshExpirationPointer(tx, params.owner);
  return { wasInserted: true, creditTransactionId: id, amountMicrodollars: amount };
}

const LEGACY_PROVENANCE: LotProvenance = {
  paid_credit_policy: 'legacy',
  credit_source: null,
  expiry_date: null,
};

type RestoredExposure = {
  /** The lot whose exposure was restored; null for untracked legacy balance. */
  lotId: string | null;
  exposure: number;
  provenance: LotProvenance;
};

/**
 * Restored exposure first covers the owner's remaining debt. Debt from other refunds still in force
 * gets a repayment allocation on the restoring lot, as a new grant would, so reversing that refund
 * later returns the principal to this lot under its own deadline.
 */
async function absorbRemainingDebt(
  tx: DrizzleTransaction,
  params: {
    owner: CreditOwner;
    holder: CreditTransaction;
    restored: RestoredExposure[];
    debtMicrodollars: number;
    usedMicrodollars: number;
    now: Date;
  }
) {
  let debt = params.debtMicrodollars;
  if (debt <= 0 || params.restored.length === 0) return;
  const refundDebts = await outstandingRefundDebts(tx, params.owner);
  const consumedUpdates = new Map<string, number>();
  const absorptionRows: (typeof credit_transactions.$inferInsert)[] = [];
  let unrelatedDebt = Math.max(
    0,
    debt - refundDebts.reduce((sum, refundDebt) => sum + refundDebt.amount, 0)
  );
  const expiryOf = ({ provenance: { expiry_date } }: RestoredExposure) =>
    expiry_date === null ? Infinity : new Date(expiry_date).getTime();
  // Same order as usage claims lots: earliest deadline first, nonexpiring last, untracked balance after lots.
  const ordered = [...params.restored].sort(
    (a, b) =>
      expiryOf(a) - expiryOf(b) ||
      Number(a.lotId === null) - Number(b.lotId === null) ||
      (a.lotId ?? '').localeCompare(b.lotId ?? '')
  );
  for (const lot of ordered) {
    const absorbed = Math.min(lot.exposure, debt);
    if (absorbed <= 0) break;
    debt -= absorbed;
    if (lot.lotId) {
      consumedUpdates.set(lot.lotId, (consumedUpdates.get(lot.lotId) ?? 0) + absorbed);
    }
    const coversUnrelated = Math.min(absorbed, unrelatedDebt);
    unrelatedDebt -= coversUnrelated;
    let attributable = absorbed - coversUnrelated;
    for (const refundDebt of refundDebts) {
      const share = Math.min(attributable, refundDebt.amount);
      if (share <= 0) continue;
      absorptionRows.push({
        kilo_user_id: params.holder.kilo_user_id,
        organization_id: params.holder.organization_id,
        source_transaction_id: lot.lotId,
        ...lot.provenance,
        amount_microdollars: 0,
        consumed_microdollars: share,
        is_free: true,
        credit_category: refundDebtAllocationCategory(refundDebt.refund.id),
        description: 'Refund debt absorbed by restored credits',
        created_at: params.now.toISOString(),
        original_baseline_microdollars_used: params.usedMicrodollars,
      });
      refundDebt.amount -= share;
      attributable -= share;
    }
  }
  if (consumedUpdates.size > 0) {
    const updates = [...consumedUpdates].map(([id, consumed]) => ({ id, consumed }));
    await tx.execute(sql`
      UPDATE ${credit_transactions} AS credit_transaction
      SET consumed_microdollars = credit_transaction.consumed_microdollars + update_values.consumed
      FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS update_values(
        id uuid,
        consumed bigint
      )
      WHERE credit_transaction.id = update_values.id
    `);
  }
  await insertCreditTransactions(tx, absorptionRows);
}

export async function restoreCreditRefund(
  tx: DrizzleTransaction,
  params: {
    owner: CreditOwner;
    sourceTransactionId: string;
    refundTransactionId: string;
    creditCategory: string;
    description: string;
    actorId?: string;
    now?: Date;
  }
): Promise<AdjustmentResult> {
  const now = params.now ?? new Date();
  const state = await reconcileCreditExpirationsInTransaction(params.owner, tx, now);
  const existing = await existingAdjustment(tx, params.owner, params.creditCategory);
  if (existing)
    return { wasInserted: false, creditTransactionId: existing.id, amountMicrodollars: 0 };
  await normalizeCreditLots(tx, params.owner, state);
  const rows = await tx
    .select()
    .from(credit_transactions)
    .where(
      and(
        ownerFilter(params.owner),
        inArray(credit_transactions.id, [params.sourceTransactionId, params.refundTransactionId])
      )
    );
  const source = rows.find(row => row.id === params.sourceTransactionId);
  const refund = rows.find(row => row.id === params.refundTransactionId);
  if (!source || !refund || refund.amount_microdollars > 0)
    throw new Error('Credit refund transaction not found');
  const allocations = await tx
    .select()
    .from(credit_transactions)
    .where(
      and(
        ownerFilter(params.owner),
        eq(credit_transactions.credit_category, refundDebtAllocationCategory(refund.id))
      )
    )
    .orderBy(asc(credit_transactions.created_at), asc(credit_transactions.id));
  const allocated = allocations.reduce(
    (sum, allocation) => sum + allocation.retired_microdollars + allocation.consumed_microdollars,
    0
  );
  const outstandingDebt = Math.max(
    0,
    -refund.amount_microdollars - refund.retired_microdollars - allocated
  );
  const debtRestored = Math.min(
    outstandingDebt,
    Math.max(0, state.microdollars_used - state.total_microdollars_acquired)
  );
  // Restored lots resume from current usage; debt they cover is consumed explicitly below.
  const baseline = state.microdollars_used;
  const expired = source.expiry_date !== null && new Date(source.expiry_date) <= now;
  const legacyRefund = refund.source_transaction_id === null;
  let amount = legacyRefund
    ? expired
      ? debtRestored
      : -refund.amount_microdollars
    : debtRestored + (expired ? 0 : refund.retired_microdollars);
  let legacyRestored = 0;
  const restored: RestoredExposure[] = [];
  const lotUpdates = new Map<string, { retired: number; consumed: number }>();
  const restorationRows: (typeof credit_transactions.$inferInsert)[] = [];
  if (!expired && refund.retired_microdollars > 0) {
    lotUpdates.set(source.id, {
      retired: Math.max(0, source.retired_microdollars - refund.retired_microdollars),
      consumed: source.consumed_microdollars,
    });
    restored.push({
      lotId: source.id,
      exposure: refund.retired_microdollars,
      provenance: provenance(source),
    });
  }
  const repaymentSourceIds = [
    ...new Set(
      allocations
        .map(allocation => allocation.source_transaction_id)
        .filter((id): id is string => id !== null)
    ),
  ];
  const repaymentSources =
    repaymentSourceIds.length === 0
      ? []
      : await tx
          .select()
          .from(credit_transactions)
          .where(inArray(credit_transactions.id, repaymentSourceIds));
  const repaymentSourcesById = new Map(
    repaymentSources.map(repaymentSource => [repaymentSource.id, repaymentSource])
  );
  for (const allocation of allocations) {
    const principal = allocation.retired_microdollars + allocation.consumed_microdollars;
    const repaymentSource = allocation.source_transaction_id
      ? repaymentSourcesById.get(allocation.source_transaction_id)
      : undefined;
    const repaymentExpired =
      repaymentSource?.expiry_date !== null &&
      repaymentSource?.expiry_date !== undefined &&
      new Date(repaymentSource.expiry_date) <= now;
    if (repaymentExpired) continue;
    const restorationId = crypto.randomUUID();
    if (repaymentSource) {
      const current = lotUpdates.get(repaymentSource.id) ?? {
        retired: repaymentSource.retired_microdollars,
        consumed: repaymentSource.consumed_microdollars,
      };
      current.retired = Math.max(0, current.retired - allocation.retired_microdollars);
      current.consumed = Math.max(0, current.consumed - allocation.consumed_microdollars);
      lotUpdates.set(repaymentSource.id, current);
      restored.push({
        lotId: repaymentSource.id,
        exposure: principal,
        provenance: provenance(repaymentSource),
      });
    } else {
      legacyRestored += principal;
      restored.push({ lotId: restorationId, exposure: principal, provenance: LEGACY_PROVENANCE });
    }
    restorationRows.push({
      id: restorationId,
      kilo_user_id: source.kilo_user_id,
      organization_id: source.organization_id,
      source_transaction_id: allocation.id,
      ...(repaymentSource ? provenance(repaymentSource) : LEGACY_PROVENANCE),
      amount_microdollars: repaymentSource ? 0 : principal,
      retired_microdollars: repaymentSource ? allocation.retired_microdollars : 0,
      consumed_microdollars: repaymentSource ? allocation.consumed_microdollars : 0,
      is_free: true,
      credit_category: `refund_debt_restored:${allocation.id}`,
      description: 'Refund repayment allocation restored',
      created_at: now.toISOString(),
      original_baseline_microdollars_used: state.microdollars_used,
      expiration_baseline_microdollars_used: baseline,
    });
    amount += principal;
  }
  if (lotUpdates.size > 0) {
    const updates = [...lotUpdates].map(([id, update]) => ({
      id,
      retired: update.retired,
      consumed: update.consumed,
      baseline,
    }));
    await tx.execute(sql`
      UPDATE ${credit_transactions} AS credit_transaction
      SET retired_microdollars = update_values.retired,
          consumed_microdollars = update_values.consumed,
          expiration_baseline_microdollars_used = update_values.baseline
      FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS update_values(
        id uuid,
        retired bigint,
        consumed bigint,
        baseline bigint
      )
      WHERE credit_transaction.id = update_values.id
    `);
  }
  await insertCreditTransactions(tx, restorationRows);
  const id = crypto.randomUUID();
  await tx.insert(credit_transactions).values({
    id,
    kilo_user_id: source.kilo_user_id,
    organization_id: source.organization_id,
    created_by_kilo_user_id: params.actorId,
    source_transaction_id: refund.id,
    ...provenance(source),
    amount_microdollars: amount - legacyRestored,
    refund_principal_microdollars: -(
      refund.refund_principal_microdollars ?? refund.amount_microdollars
    ),
    retired_microdollars: amount - legacyRestored,
    consumed_microdollars: source.consumed_microdollars,
    is_free: source.is_free,
    credit_category: params.creditCategory,
    check_category_uniqueness: true,
    description: params.description,
    created_at: now.toISOString(),
    original_baseline_microdollars_used: state.microdollars_used,
    expiration_baseline_microdollars_used: baseline,
  });
  const untracked = amount - debtRestored - restored.reduce((sum, lot) => sum + lot.exposure, 0);
  if (untracked > 0)
    restored.push({ lotId: null, exposure: untracked, provenance: LEGACY_PROVENANCE });
  await absorbRemainingDebt(tx, {
    owner: params.owner,
    holder: source,
    restored,
    debtMicrodollars: Math.max(
      0,
      state.microdollars_used - state.total_microdollars_acquired - debtRestored
    ),
    usedMicrodollars: state.microdollars_used,
    now,
  });
  await moveBalance(tx, params.owner, amount);
  await refreshExpirationPointer(tx, params.owner);
  return { wasInserted: true, creditTransactionId: id, amountMicrodollars: amount };
}

export async function retireCreditBalance(
  tx: DrizzleTransaction,
  params: {
    owner: CreditOwner;
    actorId: string;
    creditCategory: string;
    description: string;
    amountMicrodollars?: number;
    now?: Date;
  }
): Promise<number> {
  const state = await reconcileCreditExpirationsInTransaction(
    params.owner,
    tx,
    params.now ?? new Date()
  );
  const allocations = await normalizeCreditLots(tx, params.owner, state);
  const balance =
    params.amountMicrodollars ??
    Math.max(0, state.total_microdollars_acquired - state.microdollars_used);
  if (!Number.isSafeInteger(balance) || balance < 0)
    throw new Error('Invalid credit retirement amount');
  let retirementRemaining = Math.min(
    balance,
    Math.max(0, state.total_microdollars_acquired - state.microdollars_used)
  );
  const retiredUpdates = new Map<string, number>();
  const retirementRows: (typeof credit_transactions.$inferInsert)[] = [];
  let remaining = balance;
  for (const allocation of allocations) {
    const amount = Math.min(remaining, retirementRemaining, allocation.remaining_microdollars);
    if (amount <= 0) continue;
    const source = allocation.transaction;
    retiredUpdates.set(source.id, (source.retired_microdollars ?? 0) + amount);
    retirementRows.push({
      kilo_user_id: params.actorId,
      organization_id: params.owner.type === 'organization' ? params.owner.id : null,
      ...(params.owner.type === 'user' ? { kilo_user_id: params.owner.id } : {}),
      created_by_kilo_user_id: params.actorId,
      source_transaction_id: source.id,
      ...provenance(source),
      amount_microdollars: -amount,
      retired_microdollars: amount,
      is_free: true,
      credit_category: params.creditCategory,
      description: params.description,
      original_baseline_microdollars_used: state.microdollars_used,
    });
    remaining -= amount;
    retirementRemaining -= amount;
  }
  if (remaining > 0) {
    retirementRows.push({
      kilo_user_id: params.owner.type === 'user' ? params.owner.id : params.actorId,
      organization_id: params.owner.type === 'organization' ? params.owner.id : null,
      created_by_kilo_user_id: params.actorId,
      source_transaction_id: null,
      paid_credit_policy: 'legacy',
      credit_source: null,
      expiry_date: null,
      amount_microdollars: -remaining,
      retired_microdollars: 0,
      is_free: true,
      credit_category: params.creditCategory,
      description: params.description,
      original_baseline_microdollars_used: state.microdollars_used,
    });
  }
  await updateRetiredMicrodollars(tx, retiredUpdates);
  await insertCreditTransactions(tx, retirementRows);
  await moveBalance(tx, params.owner, -balance);
  await refreshExpirationPointer(tx, params.owner);
  return balance;
}

export type CreditLotTransfer = {
  to: CreditOwner;
  amountMicrodollars: number;
  outgoingCategory: string;
  incomingCategory: string;
  outgoingDescription: string;
  incomingDescription: string;
};

type TransferRecipientState = {
  owner: CreditOwner;
  used: number;
  acquired: number;
  delta: number;
};

export async function transferCreditLotsBatch(
  tx: DrizzleTransaction,
  params: {
    from: CreditOwner;
    actorId: string;
    transfers: CreditLotTransfer[];
    now?: Date;
  }
): Promise<void> {
  if (params.transfers.length === 0) return;
  for (const transfer of params.transfers) {
    if (ownerKey(params.from) === ownerKey(transfer.to))
      throw new Error('Cannot transfer credits to the same owner');
  }
  const owners = [params.from, ...params.transfers.map(transfer => transfer.to)];
  const states = await lockCreditOwners(tx, owners, params.now ?? new Date());
  const from = states.get(ownerKey(params.from));
  if (!from) throw new Error('Credit owner not found');

  let total = 0;
  for (const transfer of params.transfers) {
    const amount = transfer.amountMicrodollars;
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new Error('The total amount to distribute exceeds the available balance.');
    }
    total += amount;
  }
  if (
    !Number.isSafeInteger(total) ||
    total > from.total_microdollars_acquired - from.microdollars_used
  ) {
    throw new Error('The total amount to distribute exceeds the available balance.');
  }

  const recipients = new Map<string, TransferRecipientState>();
  for (const transfer of params.transfers) {
    const key = ownerKey(transfer.to);
    if (recipients.has(key)) continue;
    const state = states.get(key);
    if (!state) throw new Error('Credit owner not found');
    recipients.set(key, {
      owner: transfer.to,
      used: state.microdollars_used,
      acquired: state.total_microdollars_acquired,
      delta: 0,
    });
  }

  const outstandingDebtsByOwner = await outstandingRefundDebtsForOwners(
    tx,
    [...recipients.values()]
      .filter(recipient => recipient.used > recipient.acquired)
      .map(recipient => recipient.owner)
  );
  const allocations = await normalizeCreditLots(tx, params.from, from);
  const retiredTotals = new Map<string, number>();
  const transactionRows: (typeof credit_transactions.$inferInsert)[] = [];
  const repaymentRows: (typeof credit_transactions.$inferInsert)[] = [];

  const insertPair = (
    transfer: CreditLotTransfer,
    recipient: TransferRecipientState,
    moved: number,
    source?: CreditTransaction
  ) => {
    const outgoingId = crypto.randomUUID();
    const incomingId = crypto.randomUUID();
    const metadata = source
      ? provenance(source)
      : { paid_credit_policy: 'legacy', credit_source: null, expiry_date: null };
    transactionRows.push({
      id: outgoingId,
      kilo_user_id: params.from.type === 'user' ? params.from.id : params.actorId,
      organization_id: params.from.type === 'organization' ? params.from.id : null,
      created_by_kilo_user_id: params.actorId,
      ...metadata,
      source_transaction_id: source?.id,
      amount_microdollars: -moved,
      retired_microdollars: moved,
      is_free: true,
      credit_category: transfer.outgoingCategory,
      description: transfer.outgoingDescription,
      original_baseline_microdollars_used: from.microdollars_used,
    });
    transactionRows.push({
      id: incomingId,
      kilo_user_id: transfer.to.type === 'user' ? transfer.to.id : params.actorId,
      organization_id: transfer.to.type === 'organization' ? transfer.to.id : null,
      created_by_kilo_user_id: params.actorId,
      ...metadata,
      source_transaction_id: source?.id ?? outgoingId,
      amount_microdollars: moved,
      is_free: true,
      credit_category: transfer.incomingCategory,
      description: transfer.incomingDescription,
      original_baseline_microdollars_used: recipient.used,
      expiration_baseline_microdollars_used: Math.min(recipient.used, recipient.acquired),
    });
    if (recipient.used > recipient.acquired) {
      const debts = outstandingDebtsByOwner.get(ownerKey(recipient.owner));
      if (debts && debts.length > 0) {
        let repayment = Math.min(moved, Math.max(0, recipient.used - recipient.acquired));
        const debtTotal = debts.reduce((sum, debt) => sum + debt.amount, 0);
        const unrelatedDebt = Math.max(0, recipient.used - recipient.acquired - debtTotal);
        repayment = Math.max(0, repayment - unrelatedDebt);
        if (repayment > 0) {
          for (const debt of debts) {
            const amount = Math.min(repayment, debt.amount);
            if (amount <= 0) continue;
            repaymentRows.push({
              kilo_user_id: transfer.to.type === 'user' ? transfer.to.id : params.actorId,
              organization_id: transfer.to.type === 'organization' ? transfer.to.id : null,
              source_transaction_id: incomingId,
              amount_microdollars: 0,
              consumed_microdollars: amount,
              is_free: true,
              credit_category: refundDebtAllocationCategory(debt.refund.id),
              description: 'Refund debt absorbed by credit grant',
              paid_credit_policy: metadata.paid_credit_policy,
              credit_source: metadata.credit_source,
              expiry_date: metadata.expiry_date,
              original_baseline_microdollars_used: recipient.used,
            });
            debt.amount -= amount;
            repayment -= amount;
          }
        }
      }
    }
    recipient.acquired += moved;
    recipient.delta += moved;
  };

  let lotIndex = 0;
  let lotRemaining = allocations[0]?.remaining_microdollars ?? 0;
  for (const transfer of params.transfers) {
    const recipient = recipients.get(ownerKey(transfer.to));
    if (!recipient) throw new Error('Credit owner not found');
    let remaining = transfer.amountMicrodollars;
    while (remaining > 0 && lotIndex < allocations.length) {
      const allocation = allocations[lotIndex];
      if (lotRemaining <= 0) {
        lotIndex += 1;
        lotRemaining = allocations[lotIndex]?.remaining_microdollars ?? 0;
        continue;
      }
      const moved = Math.min(remaining, lotRemaining);
      const source = allocation.transaction;
      retiredTotals.set(
        source.id,
        (retiredTotals.get(source.id) ?? source.retired_microdollars ?? 0) + moved
      );
      insertPair(transfer, recipient, moved, source);
      remaining -= moved;
      lotRemaining -= moved;
    }
    if (remaining > 0) insertPair(transfer, recipient, remaining);
  }

  await updateRetiredMicrodollars(tx, retiredTotals);
  await insertCreditTransactions(tx, transactionRows);
  await insertCreditTransactions(tx, repaymentRows);

  const deltas = new Map<string, { owner: CreditOwner; delta: number }>();
  deltas.set(ownerKey(params.from), { owner: params.from, delta: -total });
  for (const [key, recipient] of recipients) {
    const existing = deltas.get(key);
    if (existing) existing.delta += recipient.delta;
    else deltas.set(key, { owner: recipient.owner, delta: recipient.delta });
  }
  const organizationDeltas = [...deltas.values()]
    .filter(entry => entry.owner.type === 'organization')
    .map(entry => ({ id: entry.owner.id.toLowerCase(), delta: entry.delta }));
  const userDeltas = [...deltas.values()]
    .filter(entry => entry.owner.type === 'user')
    .map(entry => ({ id: entry.owner.id, delta: entry.delta }));
  if (organizationDeltas.length > 0) {
    await tx.execute(sql`
      UPDATE ${organizations} AS organization
      SET
        total_microdollars_acquired = organization.total_microdollars_acquired + update_values.delta,
        microdollars_balance = organization.microdollars_balance + update_values.delta,
        updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(organizationDeltas)}::jsonb) AS update_values(
        id uuid,
        delta bigint
      )
      WHERE organization.id = update_values.id
    `);
  }
  if (userDeltas.length > 0) {
    await tx.execute(sql`
      UPDATE ${kilocode_users} AS user_account
      SET
        total_microdollars_acquired = user_account.total_microdollars_acquired + update_values.delta,
        updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(userDeltas)}::jsonb) AS update_values(
        id text,
        delta bigint
      )
      WHERE user_account.id = update_values.id
    `);
  }

  await refreshExpirationPointers(
    tx,
    [...deltas.values()].map(entry => entry.owner)
  );
}

export async function transferCreditLots(
  tx: DrizzleTransaction,
  params: {
    from: CreditOwner;
    to: CreditOwner;
    actorId: string;
    amountMicrodollars: number;
    outgoingCategory: string;
    incomingCategory: string;
    outgoingDescription: string;
    incomingDescription: string;
    now?: Date;
  }
): Promise<void> {
  await transferCreditLotsBatch(tx, {
    from: params.from,
    actorId: params.actorId,
    transfers: [
      {
        to: params.to,
        amountMicrodollars: params.amountMicrodollars,
        outgoingCategory: params.outgoingCategory,
        incomingCategory: params.incomingCategory,
        outgoingDescription: params.outgoingDescription,
        incomingDescription: params.incomingDescription,
      },
    ],
    now: params.now,
  });
}

async function refreshExpirationPointers(tx: DrizzleTransaction, owners: CreditOwner[]) {
  const uniqueOwners = [...new Map(owners.map(owner => [ownerKey(owner), owner])).values()];
  const organizationIds = uniqueOwners
    .filter(owner => owner.type === 'organization')
    .map(owner => owner.id.toLowerCase());
  const userIds = uniqueOwners.filter(owner => owner.type === 'user').map(owner => owner.id);
  const closures = alias(credit_transactions, 'adjustment_pointer_closures');
  const openPointerLot = notExists(
    tx
      .select({ id: closures.id })
      .from(closures)
      .where(eq(closures.original_transaction_id, credit_transactions.id))
  );
  const pointerConditions = and(
    gt(credit_transactions.amount_microdollars, 0),
    sql`${credit_transactions.amount_microdollars} > ${credit_transactions.retired_microdollars} + ${credit_transactions.consumed_microdollars}`,
    isNotNull(credit_transactions.expiry_date),
    openPointerLot
  );
  const nextOrganizations = new Map<string, string | null>();
  if (organizationIds.length > 0) {
    const rows = await tx
      .select({
        id: credit_transactions.organization_id,
        next: sql<Date | string | null>`min(${credit_transactions.expiry_date})`,
      })
      .from(credit_transactions)
      .where(and(inArray(credit_transactions.organization_id, organizationIds), pointerConditions))
      .groupBy(credit_transactions.organization_id);
    for (const row of rows) {
      if (!row.id) continue;
      nextOrganizations.set(
        row.id.toLowerCase(),
        row.next === null ? null : row.next instanceof Date ? row.next.toISOString() : row.next
      );
    }
    const updates = organizationIds.map(id => ({
      id,
      next_credit_expiration_at: nextOrganizations.get(id) ?? null,
    }));
    await tx.execute(sql`
      UPDATE ${organizations} AS organization
      SET
        next_credit_expiration_at = update_values.next_credit_expiration_at,
        updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS update_values(
        id uuid,
        next_credit_expiration_at timestamptz
      )
      WHERE organization.id = update_values.id
    `);
  }
  if (userIds.length > 0) {
    const rows = await tx
      .select({
        id: credit_transactions.kilo_user_id,
        next: sql<Date | string | null>`min(${credit_transactions.expiry_date})`,
      })
      .from(credit_transactions)
      .where(
        and(
          inArray(credit_transactions.kilo_user_id, userIds),
          isNull(credit_transactions.organization_id),
          pointerConditions
        )
      )
      .groupBy(credit_transactions.kilo_user_id);
    const nextUsers = new Map<string, string | null>();
    for (const row of rows) {
      nextUsers.set(
        row.id,
        row.next === null ? null : row.next instanceof Date ? row.next.toISOString() : row.next
      );
    }
    const updates = userIds.map(id => ({
      id,
      next_credit_expiration_at: nextUsers.get(id) ?? null,
    }));
    await tx.execute(sql`
      UPDATE ${kilocode_users} AS user_account
      SET
        next_credit_expiration_at = update_values.next_credit_expiration_at,
        updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS update_values(
        id text,
        next_credit_expiration_at timestamptz
      )
      WHERE user_account.id = update_values.id
    `);
  }
}
