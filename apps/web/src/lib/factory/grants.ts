import { and, eq } from 'drizzle-orm';
import type { FactoryDatabase, FactoryTransaction } from './database';
import { factoryAccessGrants, factoryJournal } from './schema';

export async function hasFactoryGrant(db: FactoryDatabase, userId: string): Promise<boolean> {
  const [grant] = await db
    .select({ userId: factoryAccessGrants.userId })
    .from(factoryAccessGrants)
    .where(
      and(eq(factoryAccessGrants.userId, userId), eq(factoryAccessGrants.role, 'factory_user'))
    )
    .limit(1);
  return grant !== undefined;
}

export async function appendFactoryJournal(
  tx: FactoryTransaction,
  entry: Pick<
    typeof factoryJournal.$inferInsert,
    'actor' | 'action' | 'target' | 'outcome' | 'planId'
  >
) {
  await tx.insert(factoryJournal).values(entry);
}

export async function changeFactoryGrant(
  db: FactoryDatabase,
  action: 'grant' | 'revoke',
  operatorId: string,
  userId: string
): Promise<boolean> {
  return db.transaction(async tx => {
    const [changed] =
      action === 'grant'
        ? await tx.insert(factoryAccessGrants).values({ userId }).onConflictDoNothing().returning()
        : await tx
            .delete(factoryAccessGrants)
            .where(eq(factoryAccessGrants.userId, userId))
            .returning();
    if (!changed) return false;

    await appendFactoryJournal(tx, {
      actor: operatorId,
      action: action === 'grant' ? 'access.granted' : 'access.revoked',
      target: userId,
      outcome: 'succeeded',
    });
    return true;
  });
}
