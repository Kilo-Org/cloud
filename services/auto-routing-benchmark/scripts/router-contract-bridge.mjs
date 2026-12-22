import { readFileSync } from 'node:fs';
import { register } from 'tsx/esm/api';

async function main() {
  const [command] = process.argv.slice(2);
  const snapshot = JSON.parse(readFileSync(0, 'utf8'));
  const unregister = register();
  try {
    const contracts = await import('@kilocode/auto-routing-contracts');
    if (command === 'classifier-model') {
      const classifierModel = contracts.resolveSnapshotClassifierModel(snapshot);
      process.stdout.write(JSON.stringify({ classifierModel }));
      return;
    }
    if (command === 'snapshot-contract') {
      const resolved = contracts.resolveRouterSnapshot(snapshot);
      process.stdout.write(
        JSON.stringify({
          classifierModel: contracts.resolveSnapshotClassifierModel(snapshot),
          versions: resolved.versions,
          tables: resolved.tables,
        })
      );
      return;
    }
    throw new Error(`Unknown router contract bridge command: ${String(command)}`);
  } finally {
    unregister();
  }
}

await main().catch(error => {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
