import { createInterface } from 'node:readline';

export function parseExecutionFlags(args: readonly string[]): { execute: boolean; yes: boolean } {
  return {
    execute: args.includes('--execute'),
    yes: args.includes('--yes') || args.includes('-y'),
  };
}

export function parseBatchExpiryArgs(
  args: readonly string[],
  defaults: { batchSize: number; concurrency: number }
): { execute: boolean; yes: boolean; batchSize: number; concurrency: number } {
  const { execute, yes } = parseExecutionFlags(args);
  let batchSize = defaults.batchSize;
  let concurrency = defaults.concurrency;

  for (const arg of args) {
    if (arg.startsWith('--batch-size=')) {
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

export function getDatabaseHost(): string {
  const dbUrl = process.env.POSTGRES_SCRIPT_URL ?? process.env.POSTGRES_URL ?? '(unknown)';
  try {
    return new URL(dbUrl).hostname;
  } catch {
    return dbUrl;
  }
}

export async function confirmProceed(message = 'Proceed? (y/N) '): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>(resolve => {
    rl.question(message, resolve);
  });
  rl.close();
  if (answer.trim().toLowerCase() !== 'y') {
    console.log('Aborted.');
    return false;
  }
  return true;
}

export function formatMicrodollarsUsd(microdollars: number): string {
  return `$${(microdollars / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
