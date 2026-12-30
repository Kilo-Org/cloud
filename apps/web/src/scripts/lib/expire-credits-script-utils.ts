import { createInterface } from 'node:readline';
import { z } from 'zod';

const creditMutationSchema = z.object({
  type: z.literal('credit_transaction'),
  id: z.string(),
  user_id: z.string(),
  old: z.object({
    expiry_date: z.string().nullable(),
    expiration_baseline_microdollars_used: z.number().nullable(),
  }),
  new: z.object({
    expiry_date: z.string(),
    expiration_baseline_microdollars_used: z.number(),
  }),
});

const userMutationSchema = z.object({
  type: z.literal('kilocode_user'),
  id: z.string(),
  old: z.object({
    next_credit_expiration_at: z.string().nullable(),
  }),
  new: z.object({
    next_credit_expiration_at_input: z.string(),
  }),
});

export const expireFreeCreditsMutationSchema = z.discriminatedUnion('type', [
  creditMutationSchema,
  userMutationSchema,
]);

export type CreditMutation = z.infer<typeof creditMutationSchema>;
export type UserMutation = z.infer<typeof userMutationSchema>;
export type ExpireFreeCreditsMutation = z.infer<typeof expireFreeCreditsMutationSchema>;

export function serializeExpireFreeCreditsMutation(mutation: ExpireFreeCreditsMutation): string {
  return `${JSON.stringify(expireFreeCreditsMutationSchema.parse(mutation))}\n`;
}

export function isExpireFreeCreditsMutationsFile(file: string): boolean {
  return file.startsWith('expire-free-credits-') && file.endsWith('.mutations.jsonl');
}

export function parseExpireFreeCreditsMutationLine(line: string): ExpireFreeCreditsMutation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw new Error(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return expireFreeCreditsMutationSchema.parse(parsed);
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
