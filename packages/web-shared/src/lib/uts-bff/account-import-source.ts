import 'server-only';
import { AccountImportRequestSchema } from '@kilocode/uts-contracts';
import { loadUtsAccountSnapshot, type AccountSnapshotRefusal } from './account-snapshot';

export async function classifyUtsImport(userId: string) {
  const source = await loadUtsAccountSnapshot(userId, 'bulk');
  if (source.outcome !== 'snapshot') return source;
  return AccountImportRequestSchema.safeParse(source.snapshot).success
    ? source
    : ({ outcome: 'unsupported_snapshot', reason: 'invalid_snapshot_contract' } as const);
}

export type SourceRefusal = AccountSnapshotRefusal['reason'] | 'invalid_snapshot_contract';
