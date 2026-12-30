import { z } from 'zod';

import { type CatalogModel } from './gguf-catalog';

/** One downloaded model. Model files hold no account data, so the list is shared by every account. */
export type GgufModelRecord = {
  readonly fileId: string;
  readonly name: string;
  readonly url: string;
  /** The model file and its projector together. */
  readonly sizeBytes: number;
  readonly contextWindow: number;
  readonly tools: boolean;
  /**
   * True only when the model has a projector file and llama.cpp reported that
   * it reads images. A record saved before projectors existed reads false.
   */
  readonly vision: boolean;
  /**
   * True only when the model's chat template reads `enable_thinking`. A record
   * saved before the switch existed reads false.
   */
  readonly thinking: boolean;
};

/** A downloaded model as the inference client needs it. */
export type GgufModelFile = {
  readonly path: string;
  /** The `n_ctx` the context is created with, which is also the model's window. */
  readonly contextWindow: number;
  /** True only when the model's own chat template was verified to render tools. */
  readonly tools: boolean;
  /** The vision projector, present only for a model verified to read images. */
  readonly projector: string | undefined;
};

/** The download in progress. One runs at a time, so storage is checked against one model. */
export type GgufDownload = {
  readonly fileId: string;
  readonly name: string;
  readonly phase: 'downloading' | 'paused' | 'verifying';
  /** True while a pause or a cancel was requested and the task has not settled it yet. */
  readonly pending: boolean;
  /** The model file and its projector together, so one bar covers both. */
  readonly written: number;
  /** Zero only while no length is known — the published size or the server's report as transfers finish. */
  readonly total: number;
  /** The current transfer was started from zero again after it stopped short. */
  readonly retrying: boolean;
};

/**
 * `space` is the device running out of room. `writeFailed` is the device
 * refusing a storage call at the end of a download - a permission or I/O
 * refusal writing the saved list, moving a file, or reading its size - which
 * says nothing about free space. `checksum` is a digest that was computed and
 * differs, so the bytes are wrong; `unreadable` is the device refusing to
 * compute one at all, which says nothing about the bytes.
 */
export type GgufDownloadProblem =
  | 'space'
  | 'network'
  | 'invalidFile'
  | 'checksum'
  | 'unreadable'
  | 'writeFailed';

export type GgufDownloadsSnapshot = {
  readonly models: readonly GgufModelRecord[];
  readonly download: GgufDownload | null;
  readonly failure: { readonly fileId: string; readonly problem: GgufDownloadProblem } | null;
  /**
   * The saved model list could not be read. Not an empty list: the picker must say
   * so and offer the retry, because nothing else tells the person why the models
   * they downloaded are missing.
   */
  readonly loadFailed: boolean;
};

/** The file a finished download wrote. Nothing here reads it; it only has to exist. */
export type GgufDownloadedFile = { readonly uri: string };

export type GgufDownloadTask = {
  /** Resolves null when paused, and rejects when cancelled or failed. */
  readonly downloadAsync: () => Promise<GgufDownloadedFile | null>;
  readonly resumeAsync: () => Promise<GgufDownloadedFile | null>;
  readonly pause: () => void;
  readonly cancel: () => void;
};

/** The file system as the store uses it. Names are relative to the models directory. */
export type GgufStorage = {
  readonly freeBytes: () => number;
  readonly list: () => readonly string[];
  readonly size: (name: string) => number;
  /** The file's SHA-256 as lowercase hex. */
  readonly sha256: (name: string) => Promise<string>;
  readonly remove: (name: string) => void;
  readonly move: (from: string, to: string) => void;
  readonly path: (name: string) => string;
  readonly readIndex: () => string | null;
  readonly writeIndex: (text: string) => void;
  readonly createDownload: (
    url: string,
    name: string,
    onProgress: (progress: { readonly bytesWritten: number; readonly totalBytes: number }) => void
  ) => GgufDownloadTask;
};

/** What a model's own files say about it, read before the model is offered. */
export type GgufInspection = {
  readonly contextWindow: number;
  readonly tools: boolean;
  /** False without a projector. */
  readonly vision: boolean;
  readonly thinking: boolean;
};

/** Throws for a file llama.cpp cannot load, and for a projector it cannot load with the model. */
export type GgufInspect = (path: string, projector: string | undefined) => Promise<GgufInspection>;

export type GgufDownloadSource =
  | { readonly kind: 'catalog'; readonly model: CatalogModel }
  | { readonly kind: 'url'; readonly fileId: string; readonly name: string; readonly url: string };

export type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

/**
 * Awaits a native call whose failure is never shown: llama.cpp reports through
 * thrown errors that carry raw text, and every caller decides from the flag.
 */
export async function settled<T>(operation: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await operation };
  } catch {
    return { ok: false };
  }
}

/**
 * Calls a native method and settles it, whichever way it fails. llama.rn frees
 * a JSI handle in place, so a context that was already released throws where
 * the method is read or invoked, before any promise exists; only a thunk can
 * catch that. `settled` alone would let the throw escape its caller.
 */
export async function attempt<T>(call: () => Promise<T>): Promise<Settled<T>> {
  try {
    return await settled(call());
  } catch {
    return { ok: false };
  }
}

/**
 * Room left free after a model lands, so a download never fills the device.
 * Checked before a download starts, or as soon as the server states a length.
 */
export const STORAGE_HEADROOM_BYTES = 512 * 1024 * 1024;

export const ggufModelName = (fileId: string) => `${fileId}.gguf`;

/** A partial download is never resumed across launches, so its name is not a model's. */
export const ggufPartialName = (fileId: string) => `${fileId}.gguf.part`;

/** The vision projector (mmproj) that belongs to a model. */
export const ggufProjectorName = (fileId: string) => `${fileId}.mmproj.gguf`;

export const ggufProjectorPartialName = (fileId: string) => `${fileId}.mmproj.gguf.part`;

const modelRecord = z.object({
  fileId: z.string().min(1),
  name: z.string(),
  url: z.string(),
  sizeBytes: z.number(),
  contextWindow: z.number().positive(),
  tools: z.boolean(),
  // Saved before projectors existed: the model reads text only.
  vision: z.boolean().default(false),
  // Saved before the thinking switch existed: the model is offered without it.
  thinking: z.boolean().default(false),
});

/** The files a record keeps on the device. */
export const recordFileNames = (record: GgufModelRecord) => [
  ggufModelName(record.fileId),
  ...(record.vision ? [ggufProjectorName(record.fileId)] : []),
];

/** The files the inference client loads for a downloaded model. */
export function modelFileOf(storage: GgufStorage, record: GgufModelRecord): GgufModelFile {
  return {
    path: storage.path(ggufModelName(record.fileId)),
    contextWindow: record.contextWindow,
    tools: record.tools,
    projector: record.vision ? storage.path(ggufProjectorName(record.fileId)) : undefined,
  };
}

/** Deletes a file that may never have been written, or may already be gone. */
export function removeQuietly(storage: GgufStorage, name: string): void {
  try {
    storage.remove(name);
  } catch {
    // Nothing to delete.
  }
}

/** Reads only the field that names a file, so an entry of another shape still protects it. */
const mentionedRecord = z.object({ fileId: z.string().min(1) }).loose();

/** Everything the saved list says, read once from its text. */
export type ParsedModelIndex = {
  readonly readable: boolean;
  readonly fullyParsed: boolean;
  readonly records: readonly GgufModelRecord[];
  readonly mentionedNames: ReadonlySet<string>;
};

function mention(names: Set<string>, fileId: string): void {
  names.add(ggufModelName(fileId));
  names.add(ggufProjectorName(fileId));
}

/**
 * Reads the saved list in one parse and one strict validation pass per entry.
 * An entry that fails strict validation still contributes the fileId it names
 * through the lightweight fallback, so cleanup protects its files.
 */
export function parseModelIndex(text: string | null): ParsedModelIndex {
  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(text ?? '[]');
  } catch {
    return { readable: false, fullyParsed: false, records: [], mentionedNames: new Set() };
  }
  if (!Array.isArray(parsed)) {
    return { readable: false, fullyParsed: false, records: [], mentionedNames: new Set() };
  }
  const records: GgufModelRecord[] = [];
  const mentionedNames = new Set<string>();
  let fullyParsed = true;
  for (const entry of parsed) {
    const record = modelRecord.safeParse(entry);
    if (record.success) {
      records.push(record.data);
      mention(mentionedNames, record.data.fileId);
    } else {
      fullyParsed = false;
      const mentioned = mentionedRecord.safeParse(entry);
      if (mentioned.success) {
        mention(mentionedNames, mentioned.data.fileId);
      }
    }
  }
  return { readable: true, fullyParsed, records, mentionedNames };
}

/**
 * The saved list, which is file input: an entry this build cannot read is
 * dropped and the others are kept. Dropping all of them would delete every
 * downloaded model on the next cleanup, which no user action can undo.
 */
export function readModelIndex(text: string | null): readonly GgufModelRecord[] {
  return parseModelIndex(text).records;
}

/**
 * Whether the saved list could be read at all. A list that cannot be read is
 * not evidence that nothing is downloaded, so cleanup must not run on it.
 */
export function modelIndexIsReadable(text: string | null): boolean {
  return parseModelIndex(text).readable;
}

/**
 * Every model and projector file the saved list names, read without trusting
 * its shape.
 *
 * An entry this build cannot parse is still an entry that describes a
 * downloaded model, so its files are protected from cleanup. Reading the list
 * strictly and then deleting whatever it does not name would destroy downloads
 * the moment a record shape changed.
 */
export function modelIndexMentionedNames(text: string | null): ReadonlySet<string> {
  return parseModelIndex(text).mentionedNames;
}

/**
 * Whether the saved list parsed in full, entry by entry.
 *
 * Only then is writing it back lossless. A list that does not parse, or that
 * holds an entry this build cannot read, is left as it is: rewriting it would
 * drop that entry, and the next launch would then delete the file it names.
 */
export function modelIndexFullyParsed(text: string | null): boolean {
  return parseModelIndex(text).fullyParsed;
}

/**
 * The model files cleanup may delete: the ones the saved list never names.
 *
 * A list that could not be read is not a list of nothing, so it deletes
 * nothing. Neither does an entry this build cannot parse delete its own file,
 * because a shape change would otherwise destroy every download at once.
 */
function orphanedFiles(input: {
  readonly names: readonly string[];
  readonly parsed: ParsedModelIndex;
  readonly kept: readonly GgufModelRecord[];
  readonly partialNames: readonly string[];
}): readonly string[] {
  const { names, parsed, kept, partialNames } = input;
  if (!parsed.readable) {
    return [];
  }
  const keep = new Set([...kept.flatMap(record => recordFileNames(record)), ...partialNames]);
  return names.filter(
    name => name.includes('.gguf') && !keep.has(name) && !parsed.mentionedNames.has(name)
  );
}

export function orphanedModelFiles(input: {
  readonly names: readonly string[];
  readonly index: string | null;
  readonly kept: readonly GgufModelRecord[];
  /** The partial files of the download in progress, which survive the cleanup. */
  readonly partialNames: readonly string[];
}): readonly string[] {
  return orphanedFiles({
    names: input.names,
    parsed: parseModelIndex(input.index),
    kept: input.kept,
    partialNames: input.partialNames,
  });
}

/**
 * The saved models whose every file is still on the device, after deleting the
 * files the saved list never names. A model whose projector is gone is not the
 * model that was verified. The download in progress owns its partial files.
 */
export function keepStoredModelsFromIndex(input: {
  readonly storage: GgufStorage;
  readonly parsed: ParsedModelIndex;
  readonly partialNames: readonly string[];
}): readonly GgufModelRecord[] {
  const names = input.storage.list();
  const kept = input.parsed.records.filter(model =>
    recordFileNames(model).every(name => names.includes(name))
  );
  const orphans = orphanedFiles({
    names,
    parsed: input.parsed,
    kept,
    partialNames: input.partialNames,
  });
  for (const name of orphans) {
    input.storage.remove(name);
  }
  return kept;
}

export function keepStoredModels(input: {
  readonly storage: GgufStorage;
  readonly index: string | null;
  readonly partialNames: readonly string[];
}): readonly GgufModelRecord[] {
  return keepStoredModelsFromIndex({
    storage: input.storage,
    parsed: parseModelIndex(input.index),
    partialNames: input.partialNames,
  });
}
