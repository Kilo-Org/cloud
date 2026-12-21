import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { eq, sql } from 'drizzle-orm';
import { authorizeDevFixture, readDevCreditAmount } from '../auth';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { credit_transactions, kilocode_users } from '@kilocode/db/schema';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await authorizeDevFixture(request);
  if (user instanceof NextResponse) return user;

  try {
    const dollarAmount = await readDevCreditAmount(request);
    if (dollarAmount === undefined) {
      return NextResponse.json({ error: 'Invalid dollar amount' }, { status: 400 });
    }

    const kiloUserId = user.id;
    const amountMicrodollars = Math.ceil(dollarAmount * 1_000_000);

    const newTransactionId = crypto.randomUUID();

    await db.transaction(async tx => {
      const [updatedUser] = await tx
        .update(kilocode_users)
        .set({
          total_microdollars_acquired: sql`${kilocode_users.total_microdollars_acquired} + ${amountMicrodollars}`,
          next_credit_expiration_at: new Date().toISOString(),
        })
        .where(eq(kilocode_users.id, kiloUserId))
        .returning({ microdollarsUsed: kilocode_users.microdollars_used });
      if (!updatedUser) throw new Error('Development fixture user no longer exists');
      await tx.insert(credit_transactions).values({
        id: newTransactionId,
        kilo_user_id: kiloUserId,
        is_free: true,
        amount_microdollars: amountMicrodollars,
        description: 'Dev tool: added credits',
        credit_category: 'dev-tools',
        original_baseline_microdollars_used: updatedUser.microdollarsUsed,
        created_by_kilo_user_id: kiloUserId,
      });
    });

    return NextResponse.json({ success: true, credit_transaction_id: newTransactionId });
  } catch (error) {
    console.error('Error adding credits:', error);
    return NextResponse.json({ error: 'Failed to add credits' }, { status: 500 });
  }
}
