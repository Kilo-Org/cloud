/** The transfer progress sink: the store owns lifecycle, this module owns byte reports. */

import { type GgufStorage, STORAGE_HEADROOM_BYTES } from './gguf-records';
import { type GgufActiveDownload as Active, currentTransfer } from './gguf-transfers';

function acceptsProgress(download: Active): boolean {
  const { state } = download;
  return state === 'downloading' || state === 'pausing' || state === 'resuming';
}

/** The byte counts a native transfer reports. */
type TransferProgress = { readonly bytesWritten: number; readonly totalBytes: number };

type ProgressReporterInput = {
  readonly storage: GgufStorage;
  /** The download the store currently owns; a report for another one is dropped. */
  readonly activeDownload: () => Active | undefined;
  readonly publish: () => void;
};

/** Progress arrives many times a second; views need at most a few updates per second. */
export const PROGRESS_THROTTLE_MS = 100;

type ProgressHandler = (progress: TransferProgress) => void;

type GgufProgressReporter = {
  (download: () => Active | undefined): ProgressHandler;
  /** Drops a pending trailing publication; every non-progress state change calls it. */
  readonly cancel: () => void;
};

/**
 * Build the progress handler. A report is accepted only for the download that is
 * still active and still accepting bytes, and a first stated length that does not
 * fit on the device ends the transfer rather than filling the disk.
 *
 * Native callbacks can arrive far faster than a view can render, so progress is
 * published on a leading edge and then at most once per interval with the latest
 * bytes flushed on a trailing edge. The first tick and a first stated length
 * publish immediately, and a lifecycle change cancels any pending trailing flush.
 */
export function createProgressReporter(input: ProgressReporterInput): GgufProgressReporter {
  let trailing: ReturnType<typeof setTimeout> | undefined = undefined;
  let scheduled: Active | undefined = undefined;
  let pending = false;

  const cancel = () => {
    if (trailing !== undefined) {
      clearTimeout(trailing);
      trailing = undefined;
    }
    scheduled = undefined;
    pending = false;
  };

  const report: GgufProgressReporter = Object.assign(
    (download: () => Active | undefined): ProgressHandler => {
      let started = false;

      const flushTrailing = () => {
        trailing = undefined;
        const latest = scheduled;
        const flush = pending;
        scheduled = undefined;
        pending = false;
        if (
          !flush ||
          latest === undefined ||
          input.activeDownload() !== latest ||
          !acceptsProgress(latest)
        ) {
          return;
        }
        input.publish();
        // A trailing publish opens the next interval, so a report arriving right
        // after it is coalesced instead of publishing again immediately.
        scheduled = latest;
        pending = false;
        trailing = setTimeout(flushTrailing, PROGRESS_THROTTLE_MS);
      };

      const publishAndThrottle = (current: Active) => {
        cancel();
        input.publish();
        scheduled = current;
        pending = false;
        trailing = setTimeout(flushTrailing, PROGRESS_THROTTLE_MS);
      };

      return (progress: TransferProgress): void => {
        const current = download();
        if (
          current === undefined ||
          input.activeDownload() !== current ||
          !acceptsProgress(current)
        ) {
          return;
        }
        // Bytes arriving after a resume mean the server accepted it.
        if (current.state === 'resuming') {
          current.state = 'downloading';
        }
        const { expected } = currentTransfer(current);
        const firstLength = current.total <= 0 && progress.totalBytes > 0;
        current.written = progress.bytesWritten;
        current.total = progress.totalBytes > 0 ? progress.totalBytes : (expected ?? 0);
        if (firstLength && expected === undefined) {
          const room = input.storage.freeBytes();
          if (room < current.total - current.written + STORAGE_HEADROOM_BYTES) {
            current.state = 'low-space';
            cancel();
            current.task.cancel();
            return;
          }
        }
        if (!started || firstLength) {
          started = true;
          publishAndThrottle(current);
          return;
        }
        if (trailing === undefined) {
          publishAndThrottle(current);
        } else {
          // Coalesce this report into the pending trailing flush.
          pending = true;
        }
      };
    },
    { cancel }
  );

  return report;
}
