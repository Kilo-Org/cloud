import { createInterface } from 'node:readline';
import * as z from 'zod';

export const EXPIRE_FREE_CREDITS_MUTATION_LOG_PREFIX = 'expire-free-credits-';
export const EXPIRE_FREE_CREDITS_MUTATION_LOG_SUFFIX = '.mutations.jsonl';

export function isExpireFreeCreditsMutationLogFile(filename: string): boolean {
  return (
    filename.startsWith(EXPIRE_FREE_CREDITS_MUTATION_LOG_PREFIX) &&
    filename.endsWith(EXPIRE_FREE_CREDITS_MUTATION_LOG_SUFFIX)
  );
}

const nullableTimestamp = z.string().min(1).nullable();
const timestamp = z.string().min(1);
const nullableMicrodollars = z.number().int().nullable();
const microdollars = z.number().int();

export const creditTransactionMutationSchema = z.object({
  type: z.literal('credit_transaction'),
  id: z.string().min(1),
  user_id: z.string().min(1),
  old: z.object({
    expiry_date: nullableTimestamp,
    expiration_baseline_microdollars_used: nullableMicrodollars,
  }),
  new: z.object({
    expiry_date: timestamp,
    expiration_baseline_microdollars_used: microdollars,
  }),
});

export const kilocodeUserMutationSchema = z.object({
  type: z.literal('kilocode_user'),
  id: z.string().min(1),
  old: z.object({
    next_credit_expiration_at: nullableTimestamp,
  }),
  new: z.object({
    next_credit_expiration_at_input: timestamp,
  }),
});

export const expireFreeCreditsMutationSchema = z.discriminatedUnion('type', [
  creditTransactionMutationSchema,
  kilocodeUserMutationSchema,
]);

export type ExpireFreeCreditsMutation = z.infer<typeof expireFreeCreditsMutationSchema>;
export type ExpireFreeCreditsCreditMutation = Extract<
  ExpireFreeCreditsMutation,
  { type: 'credit_transaction' }
>;
export type ExpireFreeCreditsUserMutation = Extract<
  ExpireFreeCreditsMutation,
  { type: 'kilocode_user' }
>;

export function serializeExpireFreeCreditsMutation(mutation: ExpireFreeCreditsMutation): string {
  return JSON.stringify(expireFreeCreditsMutationSchema.parse(mutation));
}

export function parseExpireFreeCreditsMutationLine(
  line: string,
  lineNumber?: number
): ExpireFreeCreditsMutation {
  const suffix = lineNumber === undefined ? '' : ` on line ${lineNumber}`;

  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Malformed mutation log JSON${suffix}: ${message}`, { cause: err });
  }

  const parsed = expireFreeCreditsMutationSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid mutation log record${suffix}: ${parsed.error.message}`);
  }
  return parsed.data;
}

export type ExpiryScriptArgs = {
  execute: boolean;
  yes: boolean;
  batchSize: number;
  concurrency: number;
};

export function parseExpiryScriptArgs(
  args: string[],
  defaults: { batchSize: number; concurrency?: number }
): ExpiryScriptArgs {
  let execute = false;
  let yes = false;
  let batchSize = defaults.batchSize;
  let concurrency = defaults.concurrency ?? 50;

  for (const arg of args) {
    if (arg === '--execute') {
      execute = true;
    } else if (arg === '--yes' || arg === '-y') {
      yes = true;
    } else if (arg.startsWith('--batch-size=')) {
      const value = parseInt(arg.split('=')[1], 10);
      if (isNaN(value) || value <= 0) {
        console.error(`Invalid --batch-size value: ${arg}`);
        process.exit(1);
      }
      batchSize = value;
    } else if (arg.startsWith('--concurrency=')) {
      const value = parseInt(arg.split('=')[1], 10);
      if (isNaN(value) || value <= 0) {
        console.error(`Invalid --concurrency value: ${arg}`);
        process.exit(1);
      }
      concurrency = value;
    }
  }

  return { execute, yes, batchSize, concurrency };
}

export async function confirmProceed(yes: boolean, prompt: string): Promise<boolean> {
  if (yes) return true;

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>(resolve => {
    rl.question(prompt, resolve);
  });
  rl.close();
  if (answer.trim().toLowerCase() !== 'y') {
    console.log('Aborted.');
    return false;
  }
  return true;
}

export function formatMicrodollars(microdollars: number): string {
  return `$${(microdollars / 1_000_000).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
