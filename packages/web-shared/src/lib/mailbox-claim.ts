import { kilocode_users } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, isNull, ne, or, sql } from 'drizzle-orm';

export async function lockAndFindConflictingPrimaryMailbox(
  tx: DrizzleTransaction,
  email: string,
  normalizedEmail: string,
  exceptUserId?: string
): Promise<string | undefined> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`primary-mailbox:${normalizedEmail}`}, 0))`
  );
  const [conflict] = await tx
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(
      and(
        exceptUserId === undefined ? undefined : ne(kilocode_users.id, exceptUserId),
        or(
          eq(kilocode_users.normalized_email, normalizedEmail),
          and(
            isNull(kilocode_users.normalized_email),
            sql`lower(${kilocode_users.google_user_email}) = lower(${email.trim()})`
          )
        )
      )
    )
    .limit(1);
  return conflict?.id;
}
