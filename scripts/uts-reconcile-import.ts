#!/usr/bin/env tsx
// Settle one parked bulk import from the read-only UTS receipt.
//
//   pnpm exec tsx scripts/uts-reconcile-import.ts <app_user_id> <snapshot_digest> [--apply]
//
// Without --apply it only prints the decision. A receipt that proves a different snapshot is
// never accepted; the row stays parked.
import { readUtsImportReceipt } from '@kilocode/web-shared/lib/uts-bff/account-operator';
import {
  decideReceipt,
  settleReconciledImport,
} from '@kilocode/web-shared/lib/uts-bff/reconcile-import';

async function main() {
  const [subject, digest, ...rest] = process.argv.slice(2);
  if (!subject || !digest || !/^[a-f0-9]{64}$/.test(digest)) {
    console.error('usage: uts-reconcile-import.ts <app_user_id> <snapshot_digest> [--apply]');
    process.exitCode = 2;
    return;
  }
  const apply = rest.includes('--apply');
  const receipt = await readUtsImportReceipt(subject);
  const decision = decideReceipt(receipt, digest);
  console.log(JSON.stringify({ subject, decision, applied: apply }));
  if (apply && decision !== 'mismatch') await settleReconciledImport(subject, digest, receipt);
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : 'reconciliation failed');
  process.exitCode = 1;
});
