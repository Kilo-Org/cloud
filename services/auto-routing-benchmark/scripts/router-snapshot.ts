import { readFileSync } from 'node:fs';
import { resolveRouterSnapshot } from '@kilocode/auto-routing-contracts';

try {
  const snapshot: unknown = JSON.parse(readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify(resolveRouterSnapshot(snapshot)));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
