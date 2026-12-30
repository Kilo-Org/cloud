import nativeModule from './ReactNativeSshTerminalModule';
import { type TerminalSize } from './terminal.types';

export const FEED_COALESCE_MS = 8;
export const MAX_BUFFERED_BYTES = 64 * 1024;

export type FeedSource = {
  readonly sourceId: string;
  feed(bytes: Uint8Array): void;
  onInput(listener: (bytes: Uint8Array) => void): () => void;
  onResize(listener: (size: TerminalSize) => void): () => void;
  close(exitStatus?: number | null, error?: string | null): void;
};

export function createFeedSource(): FeedSource {
  const native = nativeModule.createFeedSource();
  let buffer: Uint8Array | null = null;
  let bufferedBytes = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (bufferedBytes === 0 || buffer === null) {
      return;
    }

    const pending = buffer.subarray(0, bufferedBytes);
    bufferedBytes = 0;
    native.feed(pending);
  };

  const scheduleFlush = () => {
    if (timer !== null) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, FEED_COALESCE_MS);
  };

  const append = (bytes: Uint8Array) => {
    buffer ??= new Uint8Array(MAX_BUFFERED_BYTES);
    buffer.set(bytes, bufferedBytes);
    bufferedBytes += bytes.byteLength;
    if (bufferedBytes >= MAX_BUFFERED_BYTES) {
      flush();
      return;
    }
    scheduleFlush();
  };

  return {
    sourceId: native.sourceId,
    feed: bytes => {
      if (closed || bytes.byteLength === 0) {
        return;
      }
      if (bytes.byteLength >= MAX_BUFFERED_BYTES) {
        flush();
        native.feed(bytes);
        return;
      }
      if (bufferedBytes + bytes.byteLength > MAX_BUFFERED_BYTES) {
        flush();
      }
      append(bytes);
    },
    onInput: listener => {
      const subscription = native.addListener('onInput', listener);
      return () => {
        subscription.remove();
      };
    },
    onResize: listener => {
      const subscription = native.addListener('onResize', listener);
      return () => {
        subscription.remove();
      };
    },
    close: (exitStatus, error) => {
      closed = true;
      flush();
      native.close(exitStatus, error);
    },
  };
}
