import { z } from 'zod';

import { bytesPerParameterOf } from './hf-quant-size';

export const HF_SHA256 = /^[0-9a-f]{64}$/;
/** llama.rn loads one file; a model split across files cannot run. */
const SPLIT_FILE = /-\d{5}-of-\d{5}\.gguf$/i;

export const PROJECTOR_FILE = /mmproj/i;
const QUANT =
  /(?:^|[-_.])((?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+)*|TQ\d_\d|MXFP4(?:_MOE)?|BF16|FP16|F16|F32))(?=[-_.]|$)/i;
/** Auxiliary weights: not a quantization of the repository's model. */
export const AUXILIARY_FILE =
  /(?:^|\/)(?:mtp|dflash|draft|adapter|imatrix|lilicorr)[-_.]|\.imatrix\.|[-_.](?:fast)?mtp[-_.]|(?:^|[-_.])embeddings?[-_.](?:UD-)?(?:I?Q\d|TQ\d_\d|MXFP4(?:_MOE)?|BF16|F16|FP16|F32)[^/]*\.gguf$|(?:^|[-_.])embeddings?\.gguf$/i;

const siblingName = z.object({ rfilename: z.string().min(1) });
const siblingSize = z.number().int().positive();
const siblingNonNegativeSize = z.number().int().nonnegative();
const siblingLfs = z.object({
  sha256: z.string().regex(HF_SHA256).optional(),
  oid: z.string().regex(HF_SHA256).optional(),
});

export function quantOf(path: string): string | undefined {
  const name = path.split('/').pop() ?? path;
  return QUANT.exec(name.slice(0, -'.gguf'.length))?.[1];
}

/** Non-files, non-GGUF files, and split shards cannot be runnable quantizations. */
export function isRunnableGguf(entry: unknown): boolean {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hugging Face tree entries are untrusted JSON; this cheap guard skips Zod work for non-file entries
  if (typeof entry !== 'object' || entry === null) {
    return false;
  }
  if (!('type' in entry) || entry.type !== 'file' || !('path' in entry)) {
    return false;
  }
  return (
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hugging Face tree entries are untrusted JSON; a non-string path cannot name a runnable GGUF file
    typeof entry.path === 'string' && /\.gguf$/i.test(entry.path) && !SPLIT_FILE.test(entry.path)
  );
}

/**
 * The repository's files as tree entries when the model info carries complete
 * blob metadata for every runnable GGUF file. Missing or incomplete siblings
 * return undefined so the caller can fall back to the recursive tree endpoint.
 * Non-GGUF entries (including empty placeholder files) and non-LFS GGUF files
 * are skipped: the tree parser ignores them too, so their metadata is not
 * needed to build the quantization list.
 */
export function repoSiblingsTree(body: unknown): readonly unknown[] | undefined {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hugging Face model info is untrusted JSON; a non-object body has no siblings
  if (typeof body !== 'object' || body === null || !('siblings' in body)) {
    return undefined;
  }
  const siblings = body.siblings;
  if (!Array.isArray(siblings) || siblings.length === 0) {
    return undefined;
  }
  const tree: unknown[] = [];
  for (const entry of siblings) {
    const name = siblingName.safeParse(entry);
    if (!name.success) {
      return undefined;
    }
    const path = name.data.rfilename;
    if (isRunnableGguf({ type: 'file', path })) {
      const raw = entry as Record<string, unknown>;
      const hasLfs = 'lfs' in raw && raw.lfs !== undefined && raw.lfs !== null;
      if (hasLfs) {
        const size = siblingSize.safeParse(raw.size);
        const lfs = siblingLfs.safeParse(raw.lfs);
        if (!size.success || !lfs.success) {
          return undefined;
        }
        const oid = lfs.data.sha256 ?? lfs.data.oid;
        if (oid === undefined) {
          return undefined;
        }
        tree.push({ type: 'file', path, size: size.data, lfs: { oid } });
      } else if (!siblingNonNegativeSize.safeParse(raw.size).success) {
        // A `?blobs=true` non-LFS file has a non-negative size and no `lfs`;
        // the tree parser skips it because it has no LFS hash. A sibling
        // missing a valid size (such as a list page's `{ rfilename }` entry or
        // a null size) is incomplete and needs the recursive tree fallback.
        return undefined;
      }
    }
  }
  return tree;
}

/**
 * A list page's `siblings` normally carry only file names. Derive the smallest
 * runnable quantization's approximate size from the quantization name's bytes
 * per parameter and the repository's parameter count, so the catalog can rate
 * fit without one recursive tree request per row. A detail load replaces this
 * estimate with the exact size in the bounded cache.
 */
export function estimatedSmallestDownloadBytes(
  siblings: readonly unknown[] | undefined,
  parameters: number | undefined
): number | undefined {
  if (siblings === undefined || parameters === undefined) {
    return undefined;
  }
  const paths: string[] = [];
  for (const entry of siblings) {
    const name = siblingName.safeParse(entry);
    if (name.success && isRunnableGguf({ type: 'file', path: name.data.rfilename })) {
      paths.push(name.data.rfilename);
    }
  }
  const models = paths.filter(path => !PROJECTOR_FILE.test(path) && !AUXILIARY_FILE.test(path));
  const named = models.filter(path => quantOf(path) !== undefined);
  const candidates = named.length > 0 ? named : models;
  let estimate: number | undefined = undefined;
  for (const path of candidates) {
    const quant = quantOf(path);
    const bytesPerParameter = quant === undefined ? undefined : bytesPerParameterOf(quant);
    if (bytesPerParameter !== undefined) {
      const bytes = Math.round(parameters * bytesPerParameter);
      estimate = estimate === undefined ? bytes : Math.min(estimate, bytes);
    }
  }
  return estimate;
}
