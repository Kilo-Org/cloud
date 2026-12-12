import { z } from 'zod';
import type { ManagerEntry } from '../../src/infisical/client';

// FolderCopySchema and resolveWorkloadSecrets from 7cc4e76017:services/sts/src/bundle/resolve.ts.
type FolderCopy = { entries: ManagerEntry[]; refused: RefusedReference[] };
type RefusedReference = { path: string; name: string; version: number };
type BundleSecrets = Record<string, { value: string; version: number; id: string }>;

export const FolderCopySchema: z.ZodType<FolderCopy> = z.strictObject({
  entries: z.array(
    z.strictObject({
      path: z.string(),
      name: z.string(),
      id: z.string(),
      version: z.number().int().nonnegative(),
      value: z.string(),
    })
  ),
  refused: z.array(
    z.strictObject({ path: z.string(), name: z.string(), version: z.number().int().nonnegative() })
  ),
});

export function resolveWorkloadSecrets(
  ownPath: string,
  names: readonly string[],
  own: FolderCopy,
  shared: FolderCopy
): { secrets: BundleSecrets; missing: string[] } {
  const ownEntries = new Map<string, ManagerEntry>();
  for (const entry of own.entries) {
    if (entry.path === ownPath) ownEntries.set(entry.name, entry);
  }
  const common = new Map<string, ManagerEntry>();
  for (const entry of shared.entries) {
    if (entry.path === '/shared') common.set(entry.name, entry);
  }
  const secrets: BundleSecrets = {};
  const missing: string[] = [];
  for (const name of names) {
    const entry = ownEntries.get(name) ?? common.get(name);
    if (entry === undefined) missing.push(name);
    else secrets[name] = { value: entry.value, version: entry.version, id: entry.id };
  }
  return { secrets, missing };
}
