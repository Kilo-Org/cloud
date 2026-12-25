import { db, type DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { credit_transactions } from '@kilocode/db/schema';
import { and, inArray } from 'drizzle-orm';
import { DISQUALIFYING_FREE_WELCOME_CREDIT_CATEGORIES } from '@kilocode/web-shared/lib/legacyWelcomeCreditCategories';

export async function hasReceivedAnyFreeWelcomeCredits(userId: string) {
  return (await getUsersWithAnyFreeWelcomeCredits([userId])).has(userId);
}

export async function getUsersWithAnyFreeWelcomeCredits(
  userIds: string[],
  dbClient: DrizzleDatabase = db
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();

  const results = await dbClient
    .select({
      kilo_user_id: credit_transactions.kilo_user_id,
      credit_category: credit_transactions.credit_category,
    })
    .from(credit_transactions)
    .where(
      and(
        inArray(credit_transactions.kilo_user_id, userIds),
        inArray(credit_transactions.credit_category, DISQUALIFYING_FREE_WELCOME_CREDIT_CATEGORIES)
      )
    );

  return new Set(results.map(r => r.kilo_user_id));
}
