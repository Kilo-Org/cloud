import { z } from 'zod';

type OperationIdStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const operationIdSchema = z.uuid();

function storageKey(userId: string): string {
  return `admin:uts-recovery-clear:operation-id:${userId}`;
}

/**
 * The receipt key of one account's clear, kept until a clear succeeds. When UTS clears but the Web
 * repair fails, UTS refuses any new id as `not_quarantined`; only a replay of the original id
 * repairs the Web state, so the id must survive dialog reopenings and page reloads.
 */
export function readOrMintOperationId(storage: OperationIdStorage, userId: string): string {
  const key = storageKey(userId);
  const stored = operationIdSchema.safeParse(storage.getItem(key));
  if (stored.success) return stored.data;
  const minted = crypto.randomUUID();
  storage.setItem(key, minted);
  return minted;
}

export function forgetOperationId(storage: OperationIdStorage, userId: string): void {
  storage.removeItem(storageKey(userId));
}
