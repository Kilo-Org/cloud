import { createInterface } from 'node:readline';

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

export function getDatabaseHost(): string {
  const dbUrl = process.env.POSTGRES_SCRIPT_URL ?? process.env.POSTGRES_URL ?? '(unknown)';
  try {
    return new URL(dbUrl).hostname;
  } catch {
    return dbUrl;
  }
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
