/* eslint-disable max-lines -- the store bootstrap, scoped subscription selectors, and model helpers share one module instance */
import { requireNativeModule } from 'expo';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import { initLlama } from 'llama.rn';
import { useCallback, useRef, useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';

import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { NativeDownloadProgress } from '@/lib/native-transfer-progress';

import { localTargetId } from './backend-target';
import { ggufModelClient, projectorReadsImages } from './gguf-client';
import { ggufDownloads } from './gguf-downloads';
import {
  type GgufDownload,
  type GgufDownloadProblem,
  type GgufDownloadSource,
  type GgufDownloadsSnapshot,
  type GgufModelRecord,
  type GgufStorage,
} from './gguf-records';
import { contextWindowFor, templateSupportsThinking, templateSupportsTools } from './gguf-template';
import { THINKING_SWITCH_VARIANTS } from './effort';
import { type LocalModelProvider } from './local-models';
import { type NativeAvailability } from './native-model-client';
import { ON_DEVICE_MODEL_REASONS, ON_DEVICE_STATUS } from './on-device-model-contract';

const INDEX = 'models.json';

// The document directory: the system never purges it, unlike the cache.
const directory = new Directory(Paths.document, 'gguf-models');

function fileIn(name: string): File {
  if (!directory.exists) {
    directory.create({ intermediates: true });
  }
  return new File(directory, name);
}

/**
 * Neither expo-crypto nor expo-file-system hashes a file incrementally, and a
 * model is too large to read whole, so a local module streams the file through
 * the platform SHA-256 on a background thread.
 */
const fileHash = requireNativeModule<{ sha256File(uri: string): Promise<string> }>('KiloFileHash');

const storage: GgufStorage = {
  freeBytes: () => Paths.availableDiskSpace,
  list: () => (directory.exists ? directory.list().map(entry => entry.name) : []),
  size: name => fileIn(name).size,
  sha256: async name => {
    const hash = await fileHash.sha256File(fileIn(name).uri);
    return hash;
  },
  remove: name => {
    const file = fileIn(name);
    if (file.exists) {
      file.delete();
    }
  },
  move: (from, to) => {
    fileIn(from).moveSync(fileIn(to));
  },
  path: name => fileIn(name).uri,
  readIndex: () => {
    const file = fileIn(INDEX);
    return file.exists ? file.textSync() : null;
  },
  writeIndex: text => {
    fileIn(INDEX).writeSync(text);
  },
  createDownload: (url, name, onProgress) =>
    File.createDownloadTask(url, fileIn(name), {
      onProgress: progress => {
        const parsed = NativeDownloadProgress.safeParse(progress);
        if (parsed.success) {
          onProgress(parsed.data);
        }
      },
    }),
};

// Metal runs every layer on iOS. Android stays on the CPU: llama.rn's GPU
// paths there are experimental and limited to some Adreno and Hexagon parts.
const GPU = Platform.OS === 'ios';

const model = ggufModelClient({
  runtime: {
    init: async params => {
      const context = await initLlama({ ...params, n_gpu_layers: GPU ? 99 : 0 });
      return context;
    },
    gpu: GPU,
  },
  fileOf: fileId => downloads.file(fileId),
});

const downloads = ggufDownloads({
  storage,
  // The vocabulary and the template are enough for the window and the tool
  // rule. A projector checks its size against the model's weights, so a vision
  // model loads in full to prove it reads images. A projector llama.cpp cannot
  // load throws, which verification reads as a refused read and runs again: only
  // a projector that loads and reads no images is the verdict about the bytes.
  inspect: async (path, projector) => {
    const context = await initLlama({
      model: path,
      n_ctx: 512,
      ...(projector === undefined ? { vocab_only: true } : { n_gpu_layers: 0 }),
    });
    try {
      return {
        contextWindow: contextWindowFor(context.model.metadata),
        tools: templateSupportsTools(context.model.chatTemplates),
        vision: projector !== undefined && (await projectorReadsImages(context, projector, GPU)),
        thinking: templateSupportsThinking(context.model.metadata),
      };
    } finally {
      await context.release();
    }
  },
  release: model.release,
});

let loaded = false;

/**
 * The background listener, kept on the global scope so a module reload (fast
 * refresh) removes the one the previous instance added instead of stacking a
 * second subscription that could never be torn down.
 */
const BACKGROUND_LISTENER = Symbol.for('kilo.gguf.backgroundListener');

/**
 * The saved list is read on first use rather than at import, so startup does no file work.
 *
 * The latch goes down before `load()` publishes, and comes back up only when the read
 * failed: a read that failed must be retryable, and a read that succeeded must not be
 * repeated by the views it wakes. A failed read is not retried from the snapshot
 * getter — that runs while rendering — so the picker's retry calls `retryLoad`.
 * The background listener is installed on the same success, or a loaded llama context
 * would survive into the background.
 */
function ensureGgufStore(options: { retry?: boolean } = {}): void {
  if (loaded) {
    return;
  }
  if (downloads.snapshot().loadFailed && options.retry !== true) {
    return;
  }
  // The latch goes down before the read publishes. A successful read notifies the
  // subscribers, and a view that renders on that notification reads the store again:
  // without the latch it would re-enter this function, read the list a second time
  // while the first read is still publishing, and the second answer could fail over
  // a list that just arrived — leaving the picker's card up beside the models it found.
  loaded = true;
  if (!downloads.load()) {
    loaded = false;
    return;
  }
  // This runs only after a successful read replaced the listener the previous
  // instance installed, so a fast refresh leaves exactly one subscription behind.
  const subscription = AppState.addEventListener('change', state => {
    if (state === 'background') {
      // The system, not the model, ended an answer here: the label says so instead
      // of reading as a failure of the model the person came back to.
      void model.release(undefined, 'background');
    }
  });
  const previous = (globalThis as Partial<Record<symbol, { remove: () => void }>>)[
    BACKGROUND_LISTENER
  ];
  previous?.remove();
  (globalThis as Partial<Record<symbol, { remove: () => void }>>)[BACKGROUND_LISTENER] =
    subscription;
}

function ggufStore() {
  ensureGgufStore();
  return downloads;
}

const NO_LIMITS = { modelId: '', contextWindow: 0, maxOutputTokens: 0, systemInstructions: true };

/** The provider's own answer about whether anything is downloaded; limits are per model. */
// eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
function ggufAvailability(): Promise<NativeAvailability> {
  const snapshot = ggufStore().snapshot();
  if (snapshot.loadFailed) {
    // The saved list could not be read, so an empty `models` is not an empty
    // library: the copy has to name the failed check, not a model that is gone.
    return Promise.resolve({
      ...NO_LIMITS,
      status: ON_DEVICE_STATUS.unavailable,
      reason: ON_DEVICE_MODEL_REASONS.models_unreadable,
    });
  }
  return Promise.resolve(
    snapshot.models.length > 0
      ? { ...NO_LIMITS, status: ON_DEVICE_STATUS.available }
      : {
          ...NO_LIMITS,
          status: ON_DEVICE_STATUS.unavailable,
          reason: ON_DEVICE_MODEL_REASONS.model_unavailable,
        }
  );
}

/** Downloaded GGUF models. Options exist only for models on the device. */
export const ggufModelProvider: LocalModelProvider = {
  availability: ggufAvailability,
  client: model.client,
  facts: fileId => {
    const record = ggufStore().model(fileId);
    // A quarter of the window for the answer leaves the rest for the history.
    return record === undefined
      ? { apiKinds: [] }
      : {
          apiKinds: [],
          contextWindow: record.contextWindow,
          maxOutputTokens: Math.floor(record.contextWindow / 4),
        };
  },
  supportsTools: fileId => ggufStore().model(fileId)?.tools ?? false,
  supportsImages: fileId => ggufStore().model(fileId)?.vision ?? false,
};

export const ggufDownloadActions = {
  start: (source: GgufDownloadSource) => ggufStore().start(source),
  pause: (fileId: string) => {
    ggufStore().pause(fileId);
  },
  resume: (fileId: string) => {
    ggufStore().resume(fileId);
  },
  cancel: (fileId: string) => {
    ggufStore().cancel(fileId);
  },
  /** Read the saved list again after `snapshot.loadFailed`; the picker's retry. */
  retryLoad: () => {
    ensureGgufStore({ retry: true });
  },
  remove: async (fileId: string) => {
    await ggufStore().remove(fileId);
  },
};

/** A link names its own file: the same link is always the same model and target. */
export async function ggufUrlSource(url: string, name: string): Promise<GgufDownloadSource> {
  const digest = await digestStringAsync(CryptoDigestAlgorithm.SHA256, url);
  return { kind: 'url', fileId: `url-${digest.slice(0, 16)}`, name, url };
}

const initialSnapshot = downloads.snapshot();

/**
 * Subscribes without touching the filesystem: the lazy load runs here, in
 * React's passive effect phase after commit, rather than inside render through
 * a snapshot getter. The listener is registered before the load so the publish
 * that follows reaches this subscriber.
 */
const subscribe = (listener: () => void) => {
  const notification = { notified: false };
  const unsubscribe = downloads.subscribe(() => {
    notification.notified = true;
    listener();
  });
  ensureGgufStore();
  if (!notification.notified && downloads.snapshot() !== initialSnapshot) {
    // A sibling in the same commit may have loaded the store after this view
    // rendered the initial snapshot. Notify it so it does not stay stale.
    listener();
  }
  return unsubscribe;
};
const current = () => downloads.snapshot();

function useGgufSelector<T>(
  select: (snapshot: GgufDownloadsSnapshot) => T,
  equal: (previous: T, next: T) => boolean
): T {
  const selectRef = useRef(select);
  selectRef.current = select;
  const equalRef = useRef(equal);
  equalRef.current = equal;
  const cacheRef = useRef<
    { snapshot: GgufDownloadsSnapshot; select: typeof select; value: T } | undefined
  >(undefined);
  const getSelection = useCallback(() => {
    const snapshot = current();
    const selectNow = selectRef.current;
    const cache = cacheRef.current;
    // A selector that changed (for example a row's fileId changed) must run again
    // even when the store has not published a new snapshot.
    if (cache?.snapshot === snapshot && cache.select === selectNow) {
      return cache.value;
    }
    const next = selectNow(snapshot);
    if (cache !== undefined && equalRef.current(cache.value, next)) {
      cache.snapshot = snapshot;
      cache.select = selectNow;
      return cache.value;
    }
    cacheRef.current = { snapshot, select: selectNow, value: next };
    return next;
  }, []);
  return useSyncExternalStore(subscribe, getSelection, getSelection);
}

const currentModelRecords = () => downloads.snapshot().models;
const currentDownloading = () => downloads.snapshot().download !== null;

/** Downloaded models only, stable across download progress ticks. */
export function useGgufModelRecords(): readonly GgufModelRecord[] {
  return useSyncExternalStore(subscribe, currentModelRecords, currentModelRecords);
}

/** Whether any download exists, changing only when one starts or ends. */
export function useGgufIsDownloading(): boolean {
  return useSyncExternalStore(subscribe, currentDownloading, currentDownloading);
}

export type GgufFileState = {
  readonly record: GgufModelRecord | undefined;
  readonly download: GgufDownload | undefined;
  readonly failure: { readonly fileId: string; readonly problem: GgufDownloadProblem } | undefined;
  readonly downloading: boolean;
  readonly loadFailed: boolean;
};

const selectFileState = (fileId: string, snapshot: GgufDownloadsSnapshot): GgufFileState => ({
  record: snapshot.models.find(entry => entry.fileId === fileId),
  download: snapshot.download?.fileId === fileId ? snapshot.download : undefined,
  failure: snapshot.failure?.fileId === fileId ? snapshot.failure : undefined,
  downloading: snapshot.download !== null,
  loadFailed: snapshot.loadFailed,
});

const sameFileState = (previous: GgufFileState, next: GgufFileState): boolean =>
  previous.record === next.record &&
  previous.download === next.download &&
  previous.failure === next.failure &&
  previous.downloading === next.downloading &&
  previous.loadFailed === next.loadFailed;

/** One file's store fields, cached field-wise so unrelated progress ticks do not re-render it. */
export function useGgufFileState(fileId: string): GgufFileState {
  const select = useCallback(
    (snapshot: GgufDownloadsSnapshot) => selectFileState(fileId, snapshot),
    [fileId]
  );
  return useGgufSelector(select, sameFileState);
}

type GgufModelSectionState = {
  readonly models: readonly GgufModelRecord[];
  readonly downloadFileId: string | undefined;
  readonly downloadName: string | undefined;
  readonly failureFileId: string | undefined;
  readonly failureProblem: GgufDownloadProblem | undefined;
  readonly loadFailed: boolean;
};

const selectSectionState = (snapshot: GgufDownloadsSnapshot): GgufModelSectionState => ({
  models: snapshot.models,
  downloadFileId: snapshot.download?.fileId,
  downloadName: snapshot.download?.name,
  failureFileId: snapshot.failure?.fileId,
  failureProblem: snapshot.failure?.problem,
  loadFailed: snapshot.loadFailed,
});

const sameSectionState = (previous: GgufModelSectionState, next: GgufModelSectionState): boolean =>
  previous.models === next.models &&
  previous.downloadFileId === next.downloadFileId &&
  previous.downloadName === next.downloadName &&
  previous.failureFileId === next.failureFileId &&
  previous.failureProblem === next.failureProblem &&
  previous.loadFailed === next.loadFailed;

/** What the GGUF section shows, stable across progress ticks of the active download. */
export function useGgufModelSectionState(): GgufModelSectionState {
  return useGgufSelector(selectSectionState, sameSectionState);
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

const HF_HOST = 'huggingface.co';

/**
 * The repository a Hugging Face file link points into, or `null` when the link
 * names no repository file.
 */
function hfRepositoryPath(pathname: string): string | null {
  const [owner, repo, marker] = pathname.split('/').filter(segment => segment !== '');
  if (owner === undefined || repo === undefined) {
    return null;
  }
  // A downloadable repository file is `<owner>/<repo>/resolve/…`. A dataset or a
  // space repeats its kind as the first segment, so it names no model repository.
  if (marker !== 'resolve') {
    return null;
  }
  return `${decodeSegment(owner)}/${decodeSegment(repo)}`;
}

/**
 * Where a downloaded model came from, for the picker's subtitle: a Hugging Face
 * repository file reads as its repository, any other link as its host. A link
 * that does not parse has no place to name, so the row shows no subtitle.
 */
export function ggufModelLocator(url: string): string {
  const parsed = parseUrl(url);
  if (parsed === null) {
    return '';
  }
  if (parsed.hostname === HF_HOST) {
    const repository = hfRepositoryPath(parsed.pathname);
    if (repository !== null) {
      return repository;
    }
  }
  return parsed.hostname;
}

export function ggufModelOptions(models: readonly GgufModelRecord[]): SessionModelOption[] {
  return models.map(record => ({
    id: localTargetId('gguf', record.fileId),
    name: record.name,
    // The file id is an opaque content hash, so the subtitle names the source instead.
    displayId: ggufModelLocator(record.url),
    variants: record.thinking ? [...THINKING_SWITCH_VARIANTS] : [],
    isPreferred: false,
    showGatewayMetadata: false,
    contextWindow: record.contextWindow,
    capabilities: { tools: record.tools, images: record.vision },
  }));
}
