import {
  type GgufDownload,
  type GgufDownloadSource,
  type GgufDownloadTask,
  ggufModelName,
  ggufPartialName,
  ggufProjectorName,
  ggufProjectorPartialName,
  type GgufStorage,
  removeQuietly,
  settled,
  STORAGE_HEADROOM_BYTES,
} from './gguf-records';

/** One file of a model: the model itself, then its projector when it has one. */
export type GgufTransfer = {
  readonly url: string;
  /** Where the finished file goes once the whole model is verified. */
  readonly name: string;
  readonly part: string;
  readonly expected: number | undefined;
  /** The published SHA-256; a direct link has none. */
  readonly sha256: string | undefined;
};

/** The running states of a download in progress. */
type GgufRunningState = 'downloading' | 'resuming' | 'pausing' | 'paused' | 'verifying';

/** The one lifecycle state of a download in progress. */
export type GgufLifecycle =
  | { readonly state: GgufRunningState; readonly restarted: boolean }
  | { readonly state: 'cancelling' | 'stopping-space' };

function restarted(lifecycle: GgufLifecycle): boolean {
  return 'restarted' in lifecycle && lifecycle.restarted;
}

function running(state: GgufRunningState, lifecycle: GgufLifecycle): GgufLifecycle {
  return { state, restarted: restarted(lifecycle) };
}

/** The download in progress, as the store drives it. */
export type GgufActiveDownload = {
  readonly fileId: string;
  readonly name: string;
  readonly transfers: readonly GgufTransfer[];
  /** The transfer in progress. */
  step: number;
  /** Bytes of the transfers already finished. */
  done: number;
  task: GgufDownloadTask;
  lifecycle: GgufLifecycle;
  /** Progress of the transfer in progress. */
  written: number;
  total: number;
  /** How many times the transfer in progress has been started from zero. */
  attempts: number;
};

/** A download about to run its first transfer. */
export function activeDownload(input: {
  readonly fileId: string;
  readonly name: string;
  readonly transfers: readonly GgufTransfer[];
  readonly task: GgufDownloadTask;
}): GgufActiveDownload {
  return {
    ...input,
    step: 0,
    done: 0,
    lifecycle: { state: 'downloading', restarted: false },
    written: 0,
    total: input.transfers[0]?.expected ?? 0,
    attempts: 1,
  };
}

/** How the finished files ended up: in place, refused by the device, or gone. */
export type GgufMove = 'moved' | 'refused' | 'missing';

/**
 * Moves every finished transfer that is still a partial file to its model name.
 * A move that failed is no verdict on the bytes, so a file an earlier attempt
 * left at a model name is cleared and the remaining moves run once more.
 * `moved` when every file ends at its model name, `refused` when the device
 * refused a move and the file is still partial or its state is unknown, and
 * `missing` when no move was refused and a file is at neither place.
 */
export function moveIntoPlace(storage: GgufStorage, transfers: readonly GgufTransfer[]): GgufMove {
  const first = moveAll(storage, transfers);
  if (first === 'moved') {
    return 'moved';
  }
  const names = new Set(storage.list());
  for (const transfer of transfers) {
    // A destination is only in the way while its own partial file is still waiting.
    if (names.has(transfer.part)) {
      removeQuietly(storage, transfer.name);
    }
  }
  const second = moveAll(storage, transfers);
  if (second === 'moved') {
    return 'moved';
  }
  // A refusal is the actionable cause even when a file also vanished: the
  // device state is unknown, so the file is not called missing.
  return first === 'refused' || second === 'refused' ? 'refused' : 'missing';
}

function moveAll(storage: GgufStorage, transfers: readonly GgufTransfer[]): GgufMove {
  const names = new Set(storage.list());
  try {
    for (const transfer of transfers) {
      // A move that already happened is never repeated or undone: its partial is gone.
      if (!names.has(transfer.part) && !names.has(transfer.name)) {
        return 'missing';
      }
      if (names.has(transfer.part)) {
        storage.move(transfer.part, transfer.name);
      }
    }
    return 'moved';
  } catch {
    return 'refused';
  }
}

/**
 * What a finished transfer delivered, measured against the size it promised.
 * Undefined means the server never stated a length, so only an empty file is short.
 */
export function transferResult(
  size: number,
  expected: number | undefined
): 'whole' | 'short' | 'long' {
  if (expected === undefined) {
    return size === 0 ? 'short' : 'whole';
  }
  if (size === expected) {
    return 'whole';
  }
  return size < expected ? 'short' : 'long';
}

/** Whether a model of this size fits, counting the room a finished model needs. */
export function fitsOnDevice(storage: GgufStorage, expected: number | undefined): boolean {
  return expected === undefined || storage.freeBytes() >= expected + STORAGE_HEADROOM_BYTES;
}

/** Whether a finished transfer may run once more before the download is called failed. */
export function mayRetryTransfer(download: GgufActiveDownload): boolean {
  return download.attempts < ATTEMPTS;
}

/** Drops every partial file an earlier attempt at these transfers left behind. */
export function clearPartials(storage: GgufStorage, transfers: readonly GgufTransfer[]): void {
  for (const transfer of transfers) {
    removeQuietly(storage, transfer.part);
  }
}

/**
 * Moves the download on to the next transfer, which starts from zero with its
 * own attempts: the finished file's bytes join the running total.
 */
export function advanceTransfer(download: GgufActiveDownload, size: number): void {
  download.done += size;
  download.step += 1;
  download.lifecycle = { state: 'downloading', restarted: false };
  download.attempts = 1;
}

/** A transfer that stopped short is started from zero once more, and a file that was refused is read once more. */
const ATTEMPTS = 2;
/** `attempts` starts here on a fresh transfer, so anything above it is a retry. */
const FIRST_ATTEMPT = 1;
export const PASSES = 2;

export function currentTransfer(download: GgufActiveDownload): GgufTransfer {
  const transfer = download.transfers[download.step];
  if (transfer === undefined) {
    throw new Error('download step out of range');
  }
  return transfer;
}

/** The files a source downloads, in order. Only a catalog model names a projector. */
export function transfersOf(source: GgufDownloadSource, fileId: string): readonly GgufTransfer[] {
  const model = (
    url: string,
    expected: number | undefined,
    sha256: string | undefined
  ): GgufTransfer => ({
    url,
    name: ggufModelName(fileId),
    part: ggufPartialName(fileId),
    expected,
    sha256,
  });
  if (source.kind === 'url') {
    return [model(source.url, undefined, undefined)];
  }
  const { projector } = source.model;
  return [
    model(source.model.url, source.model.sizeBytes, source.model.sha256),
    ...(projector === undefined
      ? []
      : [
          {
            url: projector.url,
            name: ggufProjectorName(fileId),
            part: ggufProjectorPartialName(fileId),
            expected: projector.sizeBytes,
            sha256: projector.sha256,
          },
        ]),
  ];
}

/**
 * Every file with a published hash must hash to it before llama.cpp reads the
 * model, so a wrong file is never loaded. Files hash one at a time to bound
 * memory and CPU, and a file the device refused to hash is tried once more
 * without hashing the files already verified before it.
 *
 * A hash the device refused every time is `unreadable`, not `checksum`: no
 * digest was computed, so nothing about the bytes was decided. Only a digest
 * that came back and differs is the verdict itself, so it stops at once.
 */
export async function verifyChecksums(
  storage: GgufStorage,
  transfers: readonly GgufTransfer[]
): Promise<'verified' | 'checksum' | 'unreadable'> {
  for (const transfer of transfers) {
    if (transfer.sha256 !== undefined) {
      // eslint-disable-next-line no-await-in-loop -- files hash one after another on purpose
      const outcome = await verifyChecksum(storage, transfer.part, transfer.sha256);
      if (outcome !== 'verified') {
        return outcome;
      }
    }
  }
  return 'verified';
}

async function verifyChecksum(
  storage: GgufStorage,
  part: string,
  sha256: string
): Promise<'verified' | 'checksum' | 'unreadable'> {
  for (let pass = 0; pass < PASSES; pass += 1) {
    // eslint-disable-next-line no-await-in-loop -- files hash one after another on purpose
    const hash = await settled(storage.sha256(part));
    if (hash.ok) {
      return hash.value === sha256 ? 'verified' : 'checksum';
    }
  }
  return 'unreadable';
}

/** The bytes every transfer will write, or undefined while one has no stated size. */
export function expectedBytes(transfers: readonly GgufTransfer[]): number | undefined {
  let sum = 0;
  for (const transfer of transfers) {
    if (transfer.expected === undefined) {
      return undefined;
    }
    sum += transfer.expected;
  }
  return sum;
}

/** The public phase of a download's lifecycle. */
export function downloadPhase(download: GgufActiveDownload): GgufDownload['phase'] {
  if (download.lifecycle.state === 'paused') {
    return 'paused';
  }
  return download.lifecycle.state === 'verifying' ? 'verifying' : 'downloading';
}

/** Whether a progress report still belongs to the running transfer. */
export function acceptsProgress(download: GgufActiveDownload): boolean {
  return (
    download.lifecycle.state === 'downloading' ||
    download.lifecycle.state === 'resuming' ||
    download.lifecycle.state === 'pausing'
  );
}

/** Bytes arriving after a resume mean the server accepted it. */
export function recordProgress(download: GgufActiveDownload): void {
  if (download.lifecycle.state === 'resuming') {
    download.lifecycle = running('downloading', download.lifecycle);
  }
}

/** Ends the task for a reason; a cancel wins over a low-space stop. */
export function markStopping(download: GgufActiveDownload, reason: 'cancel' | 'space'): void {
  if (reason === 'space' && !acceptsProgress(download)) {
    return;
  }
  download.lifecycle = reason === 'cancel' ? { state: 'cancelling' } : { state: 'stopping-space' };
}

/** Marks the current transfer as one restarted from zero after a refused resume. */
export function markRestarted(download: GgufActiveDownload): void {
  download.lifecycle = { state: 'downloading', restarted: true };
}

/** Marks every transfer as whole and ready for verification. */
export function markVerifying(download: GgufActiveDownload): void {
  download.lifecycle = running('verifying', download.lifecycle);
}

/**
 * Asks the task to pause once. A task that refuses the call — it is already
 * stopping — leaves the request cleared, so the next press tries again instead
 * of the controls staying dead. True when the download's state changed.
 */
export function requestPause(download: GgufActiveDownload): boolean {
  if (download.lifecycle.state !== 'downloading' && download.lifecycle.state !== 'resuming') {
    return false;
  }
  const previous = download.lifecycle;
  download.lifecycle = running('pausing', previous);
  try {
    download.task.pause();
  } catch {
    download.lifecycle = previous;
  }
  return true;
}

/**
 * Puts the current transfer back at its first byte, with no pause or resume in
 * flight on it, and answers where it writes and what it expects to read.
 */
export function transferStart(download: GgufActiveDownload): GgufTransfer {
  const transfer = currentTransfer(download);
  download.written = 0;
  download.total = transfer.expected ?? 0;
  download.lifecycle = running('downloading', download.lifecycle);
  return transfer;
}

/**
 * Opens one transfer file. The device can refuse the call — a permission or
 * input/output refusal, which says nothing about free space — so a refusal is
 * answered here and the caller reports it as the download's failure. Both the
 * first transfer and every later one open through this.
 */
export function openTransfer(
  storage: GgufStorage,
  transfer: { readonly url: string; readonly part: string },
  report: (progress: { readonly bytesWritten: number; readonly totalBytes: number }) => void
): GgufDownloadTask | undefined {
  try {
    return storage.createDownload(transfer.url, transfer.part, report);
  } catch {
    return undefined;
  }
}

/** Moves a paused download back to downloading. False when it cannot resume. */
export function requestResume(download: GgufActiveDownload): boolean {
  if (download.lifecycle.state !== 'paused') {
    return false;
  }
  download.lifecycle = running('resuming', download.lifecycle);
  return true;
}

/** The task answered its pause: the download is paused and no request is in flight. */
export function markPaused(download: GgufActiveDownload): void {
  download.lifecycle = running('paused', download.lifecycle);
}

/** One bar for the whole model: the finished transfers, the current one, and those to come. */
export function downloadProgress(download: GgufActiveDownload): GgufDownload {
  const later = download.transfers
    .slice(download.step + 1)
    .reduce((sum, transfer) => sum + (transfer.expected ?? 0), 0);
  return {
    fileId: download.fileId,
    name: download.name,
    phase: downloadPhase(download),
    // A pause or a cancel the task has not answered yet: the buttons that ask for it are spent.
    pending:
      download.lifecycle.state === 'pausing' ||
      download.lifecycle.state === 'cancelling' ||
      download.lifecycle.state === 'stopping-space',
    written: download.done + download.written,
    total: download.total > 0 ? download.done + download.total + later : 0,
    // `again()` counts the attempt before it starts the transfer from zero, and
    // a refused resume drops the partial the same way (`restart()`), so either
    // backwards move is published as the retry that explains it.
    retrying: download.attempts > FIRST_ATTEMPT || restarted(download.lifecycle),
  };
}
