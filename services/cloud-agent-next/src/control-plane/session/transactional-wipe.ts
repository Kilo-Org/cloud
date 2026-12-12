import { z } from 'zod';

/** The tombstone a wipe keeps so a deleted issuer can resolve through a survivor. */
export const wipeLocatorSchema = z
  .object({
    version: z.literal(1),
    sandboxId: z.string().min(1),
    scopeId: z.string().min(1),
    allocationId: z.string().min(1),
    wrapperInstanceId: z.string().min(1),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type WipeLocator = z.infer<typeof wipeLocatorSchema>;

/** Parses a stored locator and reports whether its handle lease already passed. */
export function parseWipeLocator(
  raw: unknown,
  now: number
): { locator: WipeLocator | null; expired: boolean } {
  const parsed = wipeLocatorSchema.safeParse(raw);
  if (!parsed.success) return { locator: null, expired: false };
  return { locator: parsed.data, expired: parsed.data.expiresAt <= now };
}

/** Keeps the retained keys and deletes application state in one SQLite transaction. */
export type WipeTransactionStorage = {
  transactionSync<T>(callback: () => T): T;
  kv: {
    put(key: string, value: unknown): void;
    delete(key: string): boolean;
    list(): Iterable<[string, unknown]>;
  };
};

export type TransactionalWipeInput = {
  storage: WipeTransactionStorage;
  locatorKey: string;
  generationKey: string;
  generation: number;
  locator: WipeLocator | null;
  /** Keys written before the wipe and kept, e.g. a consumed bot launch marker. */
  retained?: Readonly<Record<string, unknown>>;
  retainKey?: (key: string) => boolean;
  writeReceipt?: () => void;
  /** Deletes the application tables through Drizzle (synchronous `.run()`). */
  deleteApplicationTables: () => void;
};

/**
 * Writes retained keys, deletes application tables and other KV keys, and
 * restores the generation without dropping the schema or migration bookkeeping.
 */
export function runTransactionalWipe(input: TransactionalWipeInput): void {
  input.storage.transactionSync(() => {
    if (input.locator !== null) input.storage.kv.put(input.locatorKey, input.locator);
    for (const [key, value] of Object.entries(input.retained ?? {}))
      input.storage.kv.put(key, value);
    input.deleteApplicationTables();
    const keys: string[] = [];
    for (const [key] of input.storage.kv.list()) keys.push(key);
    for (const key of keys) {
      if (
        (key === input.locatorKey && input.locator !== null) ||
        key === input.generationKey ||
        Object.hasOwn(input.retained ?? {}, key) ||
        input.retainKey?.(key)
      )
        continue;
      input.storage.kv.delete(key);
    }
    input.storage.kv.put(input.generationKey, input.generation);
    input.writeReceipt?.();
  });
}
