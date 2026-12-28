import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { eq, sql } from 'drizzle-orm';
import { mirrorInsertedUsage } from '@kilocode/db/microdollar-usage-v2';
import { kilocode_users, microdollar_usage } from '@kilocode/db/schema';
import { createUsageId } from '@kilocode/worker-utils/usage-id';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { authorizeDevFixture, readDevCreditAmount } from '../auth';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await authorizeDevFixture(request);
  if (user instanceof NextResponse) return user;

  const dollarAmount = await readDevCreditAmount(request);
  if (dollarAmount === undefined) {
    return NextResponse.json({ error: 'Invalid dollar amount' }, { status: 400 });
  }
  const cost = toMicrodollars(dollarAmount);

  try {
    await db.transaction(async tx => {
      const [updatedUser] = await tx
        .update(kilocode_users)
        .set({
          microdollars_used: sql`${kilocode_users.microdollars_used} + ${cost}`,
          next_credit_expiration_at: new Date().toISOString(),
        })
        .where(eq(kilocode_users.id, user.id))
        .returning({ id: kilocode_users.id });
      if (!updatedUser) throw new Error('Development fixture user no longer exists');
      const [usage] = await tx
        .insert(microdollar_usage)
        .values({
          id: createUsageId(),
          kilo_user_id: user.id,
          cost,
          provider: 'dev-tools',
          model: 'manual-consumption',
          requested_model: 'manual-consumption',
          input_tokens: 0,
          output_tokens: 0,
          cache_write_tokens: 0,
          cache_hit_tokens: 0,
        })
        .returning({ id: microdollar_usage.id });
      await mirrorInsertedUsage(tx, [usage.id]);
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error consuming development credits:', error);
    return NextResponse.json({ error: 'Failed to consume credits' }, { status: 500 });
  }
}
