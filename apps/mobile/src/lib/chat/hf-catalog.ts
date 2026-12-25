import { z } from 'zod';

import { type CatalogModel, GGUF_CATALOG } from './gguf-catalog';
import { bytesPerParameterOf } from './hf-quant-size';

const HF_ORIGIN = 'https://huggingface.co';
const HF_LIST = `${HF_ORIGIN}/api/models`;
const PAGE_SIZE = 20;

const REPO_ID = /^[\w-][\w.-]*\/[\w-][\w.-]*$/;
const REVISION = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** llama.rn loads one file; a model split across files cannot run. */
const SPLIT_FILE = /-\d{5}-of-\d{5}\.gguf$/i;
const PROJECTOR_FILE = /mmproj/i;
const QUANT =
  /(?:^|[-_.])((?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+)*|TQ\d_\d|MXFP4(?:_MOE)?|BF16|FP16|F16|F32))(?=[-_.]|$)/i;
/** Auxiliary weights: not a quantization of the repository's model. */
const AUXILIARY_FILE =
  /(?:^|\/)(?:mtp|dflash|draft|adapter|imatrix|lilicorr)[-_.]|\.imatrix\.|[-_.](?:fast)?mtp[-_.]|(?:^|[-_.])embeddings?[-_.](?:UD-)?(?:I?Q\d|TQ\d_\d|MXFP4(?:_MOE)?|BF16|F16|FP16|F32)[^/]*\.gguf$|(?:^|[-_.])embeddings?\.gguf$/i;
/** The union of files a catalog row cannot estimate a runnable quantization from. */
const UNLISTABLE_FILE = new RegExp(
  `${PROJECTOR_FILE.source}|${SPLIT_FILE.source}|${AUXILIARY_FILE.source}`,
  'i'
);

const count = z.number().nonnegative().default(0);
const entries = z.array(z.unknown());

const nonNegative = (value: unknown): value is number =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hugging Face list entries are untrusted JSON; numeric fields are checked here
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

export type HfListedModel = {
  readonly id: string;
  readonly downloads: number;
  readonly likes: number;
  readonly parameters: number | undefined;
  readonly smallestBytes: number | undefined;
  readonly vision: boolean;
};

export type HfModelPage = {
  readonly models: readonly HfListedModel[];
  /** The next page as Hugging Face links it, or undefined on the last page. */
  readonly next: string | undefined;
};

const VISION_PIPELINE = 'image-text-to-text';

/**
 * GGUF repositories with a chat template, most downloaded first. A device
 * limit filters by parameter count on the server, so every page stays full.
 */
export function hfListUrl(input: {
  readonly search: string;
  readonly maxParameters: number | undefined;
}): string {
  const params = new URLSearchParams([
    ['filter', 'gguf'],
    ['filter', 'conversational'],
    ['sort', 'downloads'],
    ['direction', '-1'],
    ['limit', String(PAGE_SIZE)],
    ['expand[]', 'downloads'],
    ['expand[]', 'likes'],
    ['expand[]', 'pipeline_tag'],
    ['expand[]', 'gguf'],
    ['expand[]', 'siblings'],
  ]);
  const search = input.search.trim();
  if (search !== '') {
    params.set('search', search);
  }
  if (input.maxParameters !== undefined) {
    params.set('num_parameters', `min:0,max:${Math.floor(input.maxParameters)}`);
  }
  return `${HF_LIST}?${params.toString()}`;
}

/** Only a next link back to the same listing is followed. */
function nextPage(link: string | null): string | undefined {
  const target = link?.match(/<([^>]+)>\s*;\s*rel="next"/)?.[1];
  return target?.startsWith(`${HF_LIST}?`) === true ? target : undefined;
}

type RawListedModel = {
  readonly id?: unknown;
  readonly downloads?: unknown;
  readonly likes?: unknown;
  readonly pipeline_tag?: unknown;
  readonly gguf?: unknown;
  readonly siblings?: unknown;
};

function positive(value: unknown): value is number {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hugging Face list entries are untrusted JSON; numeric fields are checked here
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** A malformed row is skipped, matching the list's original schema validation. */
function readListedModel(entry: unknown): HfListedModel | undefined {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hugging Face list entries are untrusted JSON; objects are validated here
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return undefined;
  }
  const raw = entry as RawListedModel;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hugging Face list entries are untrusted JSON; the id string is validated here
  if (typeof raw.id !== 'string' || !REPO_ID.test(raw.id)) {
    return undefined;
  }
  const downloads = raw.downloads === undefined ? 0 : raw.downloads;
  const likes = raw.likes === undefined ? 0 : raw.likes;
  if (!nonNegative(downloads) || !nonNegative(likes)) {
    return undefined;
  }
  const pipelineTag = raw.pipeline_tag;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hugging Face list entries are untrusted JSON; the pipeline tag is validated here
  if (pipelineTag !== undefined && typeof pipelineTag !== 'string') {
    return undefined;
  }
  let parameters: number | undefined = undefined;
  if (raw.gguf !== undefined) {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hugging Face list entries are untrusted JSON; the gguf block is validated here
    if (typeof raw.gguf !== 'object' || raw.gguf === null || Array.isArray(raw.gguf)) {
      return undefined;
    }
    const total = (raw.gguf as { readonly total?: unknown }).total;
    if (total !== undefined) {
      if (!positive(total)) {
        return undefined;
      }
      parameters = total;
    }
  }
  let siblings: readonly unknown[] | undefined = undefined;
  if (raw.siblings !== undefined) {
    if (!Array.isArray(raw.siblings)) {
      return undefined;
    }
    siblings = raw.siblings;
  }
  return {
    id: raw.id,
    downloads,
    likes,
    parameters,
    smallestBytes: listSmallestDownloadBytes(siblings, parameters),
    vision: pipelineTag === VISION_PIPELINE,
  };
}

export function readModelPage(body: unknown, link: string | null): HfModelPage {
  if (!Array.isArray(body)) {
    throw new TypeError('Expected a Hugging Face model list');
  }
  const models: HfListedModel[] = [];
  for (const entry of body) {
    const model = readListedModel(entry);
    if (model !== undefined) {
      models.push(model);
    }
  }
  return { models, next: nextPage(link) };
}

export const hfRepoInfo = z.object({
  id: z.string().regex(REPO_ID),
  sha: z.string().regex(REVISION),
  gated: z.union([z.boolean(), z.string()]).default(false),
  downloads: count,
  likes: count,
  pipeline_tag: z.string().optional(),
  cardData: z
    .object({
      license: z.union([z.string(), z.array(z.string())]).optional(),
      license_name: z.string().optional(),
    })
    .optional(),
  gguf: z
    .object({
      total: z.number().positive().optional(),
      architecture: z.string().optional(),
      context_length: z.number().positive().optional(),
      chat_template: z.string().optional(),
    })
    .optional(),
  siblings: z.array(z.unknown()).optional(),
});

const treeEntry = z.object({
  type: z.literal('file'),
  path: z.string().min(1),
  size: z.number().int().positive(),
  lfs: z.object({ oid: z.string().regex(SHA256) }),
});

const siblingEntry = z.object({
  rfilename: z.string().min(1),
  size: z.number().int().positive().optional(),
  lfs: z.object({
    sha256: z.string().regex(SHA256),
    size: z.number().int().positive().optional(),
  }),
});

type HfFile = { readonly path: string; readonly sizeBytes: number; readonly sha256: string };

/** One downloadable quantization: the file, its projector, and the pinned revision. */
export type HfQuant = {
  readonly label: string;
  readonly path: string;
  readonly model: CatalogModel;
};

export type HfModelDetail = {
  readonly id: string;
  readonly revision: string;
  /** A gated repository needs a Hugging Face account, which this app never holds. */
  readonly gated: boolean;
  readonly downloads: number;
  readonly likes: number;
  readonly license: string | undefined;
  readonly parameters: number | undefined;
  readonly architecture: string | undefined;
  readonly contextLength: number | undefined;
  /** The published chat template mentions tools; the download still verifies it. */
  readonly tools: boolean;
  readonly vision: boolean;
  readonly quants: readonly HfQuant[];
};

export const hfRepoUrl = (id: string) => `${HF_LIST}/${id}?blobs=true`;

export const hfTreeUrl = (id: string, revision: string) =>
  `${HF_LIST}/${id}/tree/${revision}?recursive=true`;
/** A route parameter names a repository only in Hugging Face's own id shape. */
export const isHfRepoId = (id: string) => REPO_ID.test(id);

const resolveUrl = (id: string, revision: string, path: string) =>
  `${HF_ORIGIN}/${id}/resolve/${revision}/${path
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')}`;

export type HfRepoInfo = z.infer<typeof hfRepoInfo>;

/** SPDX ids a card may state, mapped to the license's own display name. */
const LICENSE_NAMES = {
  'agpl-3.0': 'AGPL 3.0',
  'apache-2.0': 'Apache 2.0',
  'bsd-2-clause': 'BSD 2-Clause',
  'bsd-3-clause': 'BSD 3-Clause',
  'cc-by-4.0': 'CC BY 4.0',
  'cc-by-nc-4.0': 'CC BY-NC 4.0',
  'cc-by-nc-sa-4.0': 'CC BY-NC-SA 4.0',
  'cc-by-nc-nd-4.0': 'CC BY-NC-ND 4.0',
  'cc-by-nd-4.0': 'CC BY-ND 4.0',
  'cc-by-sa-4.0': 'CC BY-SA 4.0',
  'cc0-1.0': 'CC0 1.0',
  'gpl-2.0': 'GPL 2.0',
  'gpl-3.0': 'GPL 3.0',
  'lgpl-2.1': 'LGPL 2.1',
  'lgpl-3.0': 'LGPL 3.0',
  llama2: 'Llama 2',
  llama3: 'Llama 3',
  'llama3.1': 'Llama 3.1',
  'llama3.2': 'Llama 3.2',
  'llama3.3': 'Llama 3.3',
  mit: 'MIT',
  'mpl-2.0': 'MPL 2.0',
  'qwen-research': 'Qwen Research',
  unlicense: 'Unlicense',
} satisfies Readonly<Record<string, string>>;

function licenseOf(card: HfRepoInfo['cardData']): string | undefined {
  const license = Array.isArray(card?.license) ? card.license[0] : card?.license;
  const named = license === 'other' ? (card?.license_name ?? license) : license;
  return named === undefined
    ? undefined
    : LICENSE_NAMES[named.toLowerCase() as keyof typeof LICENSE_NAMES] || named;
}

function quantOf(path: string): string | undefined {
  const separator = path.lastIndexOf('/');
  if (separator === -1) {
    return QUANT.exec(path)?.[1];
  }
  const name = path.slice(separator + 1);
  return QUANT.exec(name.slice(0, -'.gguf'.length))?.[1];
}

function quantLabel(path: string): string {
  const name = path.split('/').pop() ?? path;
  return quantOf(path) ?? name.slice(0, -'.gguf'.length);
}

/** The path of a file entry that ends in GGUF, before runnable-file exclusions. */
function ggufPath(entry: unknown): string | undefined {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hugging Face entries are untrusted JSON; this cheap guard skips Zod work for non-objects
  if (typeof entry !== 'object' || entry === null) {
    return undefined;
  }
  if ('type' in entry) {
    if (entry.type !== 'file') {
      return undefined;
    }
  } else if (!('rfilename' in entry)) {
    return undefined;
  }
  let path: unknown = undefined;
  if ('path' in entry) {
    path = entry.path;
  } else if ('rfilename' in entry) {
    path = entry.rfilename;
  }
  if (
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Hugging Face entries are untrusted JSON; a non-string path cannot name a runnable GGUF file
    typeof path !== 'string' ||
    path.length < '.gguf'.length ||
    (!path.endsWith('.gguf') && !/\.gguf$/i.test(path))
  ) {
    return undefined;
  }
  return path;
}

/** The path of a file entry that could be a runnable single-file quantization. */
function runnableGgufPath(entry: unknown): string | undefined {
  const path = ggufPath(entry);
  if (path === undefined) {
    return undefined;
  }
  return path.includes('-of-') && SPLIT_FILE.test(path) ? undefined : path;
}

/** Non-files, non-GGUF files, and split shards cannot be runnable quantizations. */
function isRunnableGguf(entry: unknown): boolean {
  return runnableGgufPath(entry) !== undefined;
}

/** The file metadata both tree entries and repository siblings can carry. */
function toHfFile(entry: unknown): HfFile | undefined {
  const tree = treeEntry.safeParse(entry);
  if (tree.success) {
    return { path: tree.data.path, sizeBytes: tree.data.size, sha256: tree.data.lfs.oid };
  }
  const sibling = siblingEntry.safeParse(entry);
  if (!sibling.success) {
    return undefined;
  }
  const sizeBytes = sibling.data.lfs.size ?? sibling.data.size;
  return sizeBytes === undefined
    ? undefined
    : {
        path: sibling.data.rfilename,
        sizeBytes,
        sha256: sibling.data.lfs.sha256,
      };
}

/** Smallest first. */
function ggufFiles(tree: unknown): readonly HfFile[] {
  const files: HfFile[] = [];
  for (const entry of entries.parse(tree)) {
    if (isRunnableGguf(entry)) {
      const file = toHfFile(entry);
      if (file !== undefined) {
        files.push(file);
      }
    }
  }
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes ships no Array.prototype.toSorted; the list is local
  return files.sort((a, b) => a.sizeBytes - b.sizeBytes);
}

/**
 * A catalog row's estimated smallest download, from the runnable filenames the
 * list response carries and the repository's stated parameter count. Exact
 * sizes replace it once a detail query seeds the cache.
 */
function listSmallestDownloadBytes(
  siblings: readonly unknown[] | undefined,
  parameters: number | undefined
): number | undefined {
  if (siblings === undefined || parameters === undefined) {
    return undefined;
  }
  let smallest: number | undefined = undefined;
  for (const entry of siblings) {
    const path = ggufPath(entry);
    if (path !== undefined && !UNLISTABLE_FILE.test(path)) {
      const quant = quantOf(path);
      const bytesPerParameter = quant === undefined ? undefined : bytesPerParameterOf(quant);
      if (
        bytesPerParameter !== undefined &&
        (smallest === undefined || bytesPerParameter < smallest)
      ) {
        smallest = bytesPerParameter;
      }
    }
  }
  return smallest === undefined ? undefined : Math.round(parameters * smallest);
}

/** Whether repository siblings already carry blob sizes and hashes for every runnable GGUF. */
export function siblingsHaveBlobMetadata(siblings: readonly unknown[] | undefined): boolean {
  if (siblings === undefined) {
    return false;
  }
  let runnable = 0;
  for (const entry of siblings) {
    if (isRunnableGguf(entry)) {
      runnable += 1;
      if (toHfFile(entry) === undefined) {
        return false;
      }
    }
  }
  return runnable > 0;
}

/** The projector with the model's own quantization, else the smallest one. */
function projectorFor(label: string, projectors: readonly HfFile[]): HfFile | undefined {
  return (
    projectors.find(
      projector =>
        quantLabel(projector.path).localeCompare(label, 'en', { sensitivity: 'accent' }) === 0
    ) ?? projectors[0]
  );
}

/**
 * The model files, smallest first. Auxiliary weights (MTP, draft, adapter,
 * importance matrix, embedding) are never the model, and neither is a file far
 * too small for the stated parameters at its quantization's bytes per weight.
 * The 0.65 factor leaves room for tied embeddings and a smaller vocabulary; a
 * file without a quantization name, or a repository with no stated parameter
 * count, is not judged.
 */
function quantFiles(files: readonly HfFile[], parameters: number | undefined): readonly HfFile[] {
  const models = files.filter(file => {
    if (PROJECTOR_FILE.test(file.path) || AUXILIARY_FILE.test(file.path)) {
      return false;
    }
    if (parameters === undefined) {
      return true;
    }
    const quant = quantOf(file.path);
    const bytesPerParameter = quant === undefined ? undefined : bytesPerParameterOf(quant);
    return (
      bytesPerParameter === undefined || file.sizeBytes >= parameters * bytesPerParameter * 0.65
    );
  });
  const named = models.filter(file => quantOf(file.path) !== undefined);
  return named.length > 0 ? named : models;
}

/**
 * The bytes of the smallest quantization and its projector: the best fit the
 * repository offers. The parameter count filters files that cannot be the
 * model the entry claims to be.
 */
export function smallestDownloadBytes(tree: unknown, parameters?: number): number | undefined {
  const files = ggufFiles(tree);
  const [smallest] = quantFiles(files, parameters);
  if (smallest === undefined) {
    return undefined;
  }
  const projectors = files.filter(file => PROJECTOR_FILE.test(file.path));
  return smallest.sizeBytes + (projectorFor(quantLabel(smallest.path), projectors)?.sizeBytes ?? 0);
}

const CURATED = new Map(GGUF_CATALOG.map(model => [model.sha256, model]));

/** The repository name without the conventional GGUF suffix, read as words. */
export function hfModelName(id: string): string {
  const name = id.split('/').pop() ?? id;
  return name
    .replace(/[-_.]gguf$/i, '')
    .replaceAll(/-+/g, ' ')
    .trim();
}

/**
 * Every single-file quantization a repository offers, smallest first, each
 * pinned to the revision the tree was read at. The content hash names the
 * file on the device, so the same bytes are never downloaded twice, and a
 * file the pinned catalog already offers keeps the catalog's identity.
 */
export function readModelDetail(info: HfRepoInfo, tree: unknown): HfModelDetail {
  const files = ggufFiles(tree);
  const projectors = files.filter(file => PROJECTOR_FILE.test(file.path));
  const license = licenseOf(info.cardData);
  const name = hfModelName(info.id);
  const quants = quantFiles(files, info.gguf?.total).map((file): HfQuant => {
    const label = quantLabel(file.path);
    const curated = CURATED.get(file.sha256);
    if (curated !== undefined) {
      return { label, path: file.path, model: curated };
    }
    const projector = projectorFor(label, projectors);
    return {
      label,
      path: file.path,
      model: {
        fileId: `hf-${file.sha256.slice(0, 16)}`,
        name: `${name} (${label})`,
        url: resolveUrl(info.id, info.sha, file.path),
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        license: license ?? '',
        ...(projector === undefined
          ? {}
          : {
              projector: {
                url: resolveUrl(info.id, info.sha, projector.path),
                sizeBytes: projector.sizeBytes,
                sha256: projector.sha256,
              },
            }),
      },
    };
  });
  return {
    id: info.id,
    revision: info.sha,
    gated: info.gated !== false,
    downloads: info.downloads,
    likes: info.likes,
    license,
    parameters: info.gguf?.total,
    architecture: info.gguf?.architecture,
    contextLength: info.gguf?.context_length,
    tools: info.gguf?.chat_template?.includes('tools') === true,
    vision: info.pipeline_tag === VISION_PIPELINE || projectors.length > 0,
    quants,
  };
}
