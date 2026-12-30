import { mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inArray } from 'drizzle-orm';
import { db, primaryDatabaseHost } from '@kilocode/web-shared/lib/drizzle';
import { isLoopbackHostname } from '@kilocode/web-shared/lib/loopback-host';
import { credit_transactions, kilocode_users } from '@kilocode/db/schema';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';

export const MICRODOLLARS = 1_000_000; // $1

export function assertLocalDatabase() {
  if (process.env.USE_PRODUCTION_DB === 'true') {
    console.error('ABORT: USE_PRODUCTION_DB=true selects a remote database; refusing to run.');
    process.exit(1);
  }
  const databaseHost = primaryDatabaseHost();
  if (!isLoopbackHostname(databaseHost)) {
    console.error(`ABORT: Expected a loopback database host but got: ${databaseHost}`);
    process.exit(1);
  }
}

export function makeUser(id: string, spent: number, acquired: number) {
  return defineTestUserInsert({
    id,
    google_user_email: `${id}@test.local`,
    stripe_customer_id: `stripe-${id}`,
    microdollars_used: spent * MICRODOLLARS,
    total_microdollars_acquired: acquired * MICRODOLLARS,
  });
}

export function makeCredit(
  userId: string,
  amount: number,
  opts: {
    category?: string;
    description?: string | null;
    isFree?: boolean;
    expiryDate?: string | null;
    organizationId?: string | null;
    originalBaseline?: number;
  } = {}
) {
  return {
    kilo_user_id: userId,
    amount_microdollars: amount * MICRODOLLARS,
    is_free: opts.isFree ?? true,
    credit_category: opts.category ?? 'automatic-welcome-credits',
    description:
      opts.description ??
      'Free credits for new users, obtained by stych approval, card validation, or maybe some other method',
    expiry_date: opts.expiryDate ?? null,
    organization_id: opts.organizationId ?? null,
    original_baseline_microdollars_used: (opts.originalBaseline ?? 0) * MICRODOLLARS,
    check_category_uniqueness: false,
  };
}

export function generateTestCsv(extraRows: string[] = []): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'expire-test-'));
  const csvPath = path.join(dir, 'input.csv');

  const csvContent = [
    'CREDIT_CATEGORY,SHOULD_EXPIRE,DESCRIPTION,RECORDS,USERS,BLOCKED_USERS,FIRST_ISSUED_AT,LAST_ISSUED_AT,AMOUNT_GRANTED_USD,PCT,EXPIRE_IN_DAYS,REVIEWED_BY',
    'automatic-welcome-credits,TRUE,"Free credits for new users, obtained by stych approval, card validation, or maybe some other method",0,0,0,,,,,30,test',
    'referral-redeeming-bonus,TRUE,,0,0,0,,,,,30,test',
    'card-validation-upgrade,TRUE,Upgrade credits for passing card validation after having already passed Stytch validation.,0,0,0,,,,,30,test',
    'card-validation-no-stytch,TRUE,Free credits for passing card validation without prior Stytch validation.,0,0,0,,,,,30,test',
    'stytch-validation,TRUE,Free credits for passing Stytch fraud detection.,0,0,0,,,,,30,test',
    ...extraRows,
  ].join('\n');

  writeFileSync(csvPath, csvContent);
  return csvPath;
}

export async function cleanupTestData(userIds: string[], csvPath: string): Promise<void> {
  console.log('\nCleaning up test data...');
  await db.delete(credit_transactions).where(inArray(credit_transactions.kilo_user_id, userIds));
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
  if (csvPath) {
    try {
      unlinkSync(csvPath);
    } catch {
      // ignore — temp file cleanup is best-effort
    }
  }
  console.log('  Done.\n');
}

export type AssertionResult = { name: string; passed: boolean; detail?: string };
