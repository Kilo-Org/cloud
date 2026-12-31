import { SHARED_SECRET_FOLDER_PATH } from '@kilocode/sts-contracts';
import { z } from 'zod';
import {
  entryKey,
  FolderCopySchema,
  ReferenceRowSchema,
  ServedEntrySchema,
  type FolderCopy,
} from '../../bundle/resolve';
import {
  openJson,
  openJsonWithKey,
  sealJson,
  sealJsonWithKey,
  type SealedPayload,
} from '../../crypto/aes';
import type { SnapshotFolder } from '../../db/refresher-schema';
import { RetainedSinceMapSchema, type RetainedSinceMap } from '../../types';

type Sidecar = SealedPayload | null | undefined;
export type SealedCopy = { canonical: SealedPayload; sidecar: SealedPayload };

const SidecarEnvelopeSchema = z.strictObject({ iv: z.string(), ciphertext: z.string() });
const SidecarSchema = z.strictObject({
  snapshotIv: z.string(),
  references: z.array(ReferenceRowSchema).optional(),
  aliases: z.array(z.tuple([z.number().int().nonnegative(), ServedEntrySchema])),
});

function sidecarKey(folder: SnapshotFolder): string {
  return `manager-folder-sidecar-v1:${folder}`;
}

export function readSidecar(kv: SyncKvStorage, folder: SnapshotFolder): Sidecar {
  const raw: unknown = kv.get(sidecarKey(folder));
  if (raw === undefined) return undefined;
  return SidecarEnvelopeSchema.safeParse(raw).data ?? null;
}

export function writeSidecar(
  kv: SyncKvStorage,
  folder: SnapshotFolder,
  sidecar: SealedPayload
): void {
  kv.put(sidecarKey(folder), sidecar);
}

export function pairSharedSidecar(kv: SyncKvStorage, pairedFolder: SnapshotFolder): void {
  const shared: unknown = kv.get(sidecarKey(SHARED_SECRET_FOLDER_PATH));
  if (shared === undefined) kv.delete(sidecarKey(pairedFolder));
  else kv.put(sidecarKey(pairedFolder), shared);
}

/**
 * Retention stamps beside a folder snapshot, keyed by `path\nname`. Plain KV, additive:
 * an older binary ignores the key outright, and a missing or malformed value reads as no
 * retention (never as infinitely old), exactly like a snapshot sealed before tracking.
 */
function retainedSinceKey(folder: SnapshotFolder): string {
  return `manager-folder-retained-since-v1:${folder}`;
}

export function readRetainedSince(kv: SyncKvStorage, folder: SnapshotFolder): RetainedSinceMap {
  const parsed = RetainedSinceMapSchema.safeParse(kv.get(retainedSinceKey(folder)));
  return parsed.success ? parsed.data : {};
}

export function writeRetainedSince(
  kv: SyncKvStorage,
  folder: SnapshotFolder,
  retainedSince: RetainedSinceMap
): void {
  if (Object.keys(retainedSince).length === 0) kv.delete(retainedSinceKey(folder));
  else kv.put(retainedSinceKey(folder), retainedSince);
}

export function pairSharedRetainedSince(kv: SyncKvStorage, pairedFolder: SnapshotFolder): void {
  const shared: unknown = kv.get(retainedSinceKey(SHARED_SECRET_FOLDER_PATH));
  if (shared === undefined) kv.delete(retainedSinceKey(pairedFolder));
  else kv.put(retainedSinceKey(pairedFolder), shared);
}

export function sameSidecar(left: Sidecar, right: Sidecar): boolean {
  return (
    left === right ||
    (left != null && right != null && left.iv === right.iv && left.ciphertext === right.ciphertext)
  );
}

export async function sealCopy(
  key: string,
  copy: FolderCopy,
  cryptoKey?: CryptoKey
): Promise<SealedCopy> {
  let approvalDependent: Set<string> | undefined;
  for (const reference of copy.references ?? []) {
    if (reference.target !== null) {
      (approvalDependent ??= new Set()).add(entryKey(reference));
    }
  }
  let plainEntries: FolderCopy['entries'] | undefined;
  const aliases: Array<[number, FolderCopy['entries'][number]]> = [];
  for (const [index, entry] of copy.entries.entries()) {
    if (entry.sharedTarget === undefined && !approvalDependent?.has(entryKey(entry))) {
      plainEntries?.push(entry);
    } else {
      plainEntries ??= copy.entries.slice(0, index);
      aliases.push([index, entry]);
    }
  }
  // An old refresher can retain and reseal a plain last-good value without its provenance.
  // Keep both resolved aliases and last-good values that still require alias approval out of it.
  const canonicalPayload = { entries: plainEntries ?? copy.entries, refused: copy.refused };
  const canonical =
    cryptoKey !== undefined
      ? await sealJsonWithKey(cryptoKey, canonicalPayload)
      : await sealJson(key, canonicalPayload);
  const sidecarPayload = {
    snapshotIv: canonical.iv,
    references: copy.references,
    aliases,
  };
  const sidecar =
    cryptoKey !== undefined
      ? await sealJsonWithKey(cryptoKey, sidecarPayload)
      : await sealJson(key, sidecarPayload);
  return { canonical, sidecar };
}

export async function openCopy(
  key: string,
  canonical: SealedPayload,
  sidecar: Sidecar,
  cryptoKey?: CryptoKey
): Promise<{ copy: FolderCopy; inline: boolean } | null> {
  const open = (sealed: SealedPayload) =>
    cryptoKey !== undefined ? openJsonWithKey(cryptoKey, sealed) : openJson(key, sealed);
  try {
    const copy = FolderCopySchema.parse(await open(canonical));
    if (
      copy.references !== undefined ||
      copy.entries.some(entry => entry.sharedTarget !== undefined)
    ) {
      return { copy, inline: true };
    }
    if (sidecar === undefined) return { copy, inline: false };
    if (sidecar === null) return null;

    const metadata = SidecarSchema.parse(await open(sidecar));
    // A pre-alias writer can replace the canonical row without touching the sidecar.
    if (metadata.snapshotIv !== canonical.iv) return { copy, inline: false };
    if (metadata.aliases.length > 0) {
      const entries: FolderCopy['entries'] = [];
      let plainIndex = 0;
      let aliasIndex = 0;
      const length = copy.entries.length + metadata.aliases.length;
      for (let index = 0; index < length; index++) {
        const alias = metadata.aliases[aliasIndex];
        if (alias !== undefined && alias[0] === index) {
          entries.push(alias[1]);
          aliasIndex++;
        } else {
          const entry = copy.entries[plainIndex++];
          if (entry === undefined) return null;
          entries.push(entry);
        }
      }
      copy.entries = entries;
    }
    copy.references = metadata.references;
    return { copy, inline: false };
  } catch {
    return null;
  }
}
