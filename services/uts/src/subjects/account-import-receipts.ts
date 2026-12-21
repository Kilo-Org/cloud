import { sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { accountImportReceipts, type signInMethods } from '../db/schema';

type Method = Pick<typeof signInMethods.$inferInsert, 'provider' | 'providerSubject'>;

export async function recordImportReceipts(
  tx: UtsDb,
  accountId: string,
  methods: readonly Method[]
) {
  if (methods.length === 0) return;
  await tx.execute(sql`
    INSERT INTO ${accountImportReceipts} (account_id, provider, provider_subject, xid)
    VALUES ${sql.join(
      methods.map(
        method => sql`(${accountId}, ${method.provider},
      ${method.providerSubject}, pg_current_xact_id())`
      ),
      sql`, `
    )}
    ON CONFLICT (account_id, provider, provider_subject) DO UPDATE SET xid = excluded.xid
  `);
}
