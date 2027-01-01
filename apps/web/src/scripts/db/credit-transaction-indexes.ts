import { db } from '@kilocode/web-shared/lib/drizzle';
import { provisionConcurrentIndex, type ConcurrentIndexDb } from '@/scripts/lib/concurrent-index';

export type CreditTransactionIndexScriptArgs = {
  execute: boolean;
};

type CreditTransactionIndexDb = ConcurrentIndexDb;

const creditTransactionIndexDefinitions = [
  {
    name: 'IDX_credit_transactions_user_negative_created',
    statement:
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_credit_transactions_user_negative_created" ON "credit_transactions" ("kilo_user_id", "created_at") WHERE "amount_microdollars" < 0',
  },
  {
    name: 'IDX_credit_transactions_org_negative_created',
    statement:
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_credit_transactions_org_negative_created" ON "credit_transactions" ("organization_id", "created_at") WHERE "amount_microdollars" < 0 AND "organization_id" IS NOT NULL',
  },
];

function usage(): string {
  return [
    'Usage:',
    '  pnpm --filter web script:run db credit-transaction-indexes [--execute]',
    '',
    'Defaults to dry-run. --execute creates the credit transaction indexes concurrently.',
  ].join('\n');
}

export function parseCreditTransactionIndexScriptArgs(
  args: string[]
): CreditTransactionIndexScriptArgs {
  if (args.length === 0) return { execute: false };
  if (args.length === 1 && args[0] === '--execute') return { execute: true };
  throw new Error(`Unknown arguments: ${args.join(' ')}.\n${usage()}`);
}

export async function provisionCreditTransactionIndexes(
  fromDb: CreditTransactionIndexDb,
  options: CreditTransactionIndexScriptArgs
): Promise<void> {
  console.log(
    JSON.stringify({
      mode: options.execute ? 'execute' : 'dry-run',
      indexes: creditTransactionIndexDefinitions.map(index => index.name),
    })
  );

  for (const index of creditTransactionIndexDefinitions) {
    await provisionConcurrentIndex({
      fromDb,
      schemaName: 'public',
      indexName: index.name,
      tableName: 'credit_transactions',
      dropStatement: `DROP INDEX CONCURRENTLY IF EXISTS "public"."${index.name}"`,
      createStatement: index.statement,
      execute: options.execute,
      onInspected: ({ initialState, action }) => {
        console.log(
          JSON.stringify({
            mode: options.execute ? 'execute-index' : 'dry-run-index',
            indexName: index.name,
            initialState: initialState
              ? { valid: initialState.is_valid, ready: initialState.is_ready }
              : null,
            action,
          })
        );
      },
    });
  }
}

export async function run(...args: string[]): Promise<void> {
  await provisionCreditTransactionIndexes(db, parseCreditTransactionIndexScriptArgs(args));
}
