import {
  PREVIEW_TUNNEL_DATA_MAX_BYTES,
  PREVIEW_TUNNEL_WINDOW_BYTES,
} from './preview-tunnel-protocol.js';

/**
 * Credit flow for one direction of one preview tunnel stream. The sender
 * starts with one window of credit and spends it on data frames; the receiver
 * grants credit back when its consumer reads. Both tunnel ends use these.
 */

/** The sender's credit. `take(n)` waits until n bytes of credit exist. */
export class CreditGate {
  private credit = PREVIEW_TUNNEL_WINDOW_BYTES;
  private waiters: Array<() => void> = [];
  private failure: Error | null = null;

  /** Adds a grant; false when it would exceed the window, which is a protocol violation. */
  grant(bytes: number): boolean {
    if (this.credit + bytes > PREVIEW_TUNNEL_WINDOW_BYTES) return false;
    this.credit += bytes;
    this.wake();
    return true;
  }

  fail(error: Error): void {
    this.failure ??= error;
    this.wake();
  }

  async take(bytes: number): Promise<void> {
    while (this.credit < bytes) {
      if (this.failure !== null) throw this.failure;
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    if (this.failure !== null) throw this.failure;
    this.credit -= bytes;
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }
}

/** The initial receive buffer size; it doubles on demand up to the window. */
export const PREVIEW_TUNNEL_INITIAL_BUFFER_BYTES = 4 * 1024;
/** Credit is granted back once this many consumed bytes are batched. */
export const PREVIEW_TUNNEL_CREDIT_BATCH_BYTES = PREVIEW_TUNNEL_WINDOW_BYTES / 2;

/**
 * The receiver's body: chunks wait here until the consumer reads, and the
 * credit for a chunk goes back when the consumer takes it. It never holds more
 * than one window, because more is a protocol violation.
 */
export class InboundBody {
  readonly stream: ReadableStream<Uint8Array>;
  private buffer: Uint8Array | null = null;
  private readOffset = 0;
  private queuedBytes = 0;
  private direct: Uint8Array | null = null;
  private consumedBytes = 0;
  private waiter: (() => void) | null = null;
  private ended = false;
  private failure: Error | null = null;
  private readonly onConsumed: (bytes: number) => void;

  constructor(callbacks: {
    onConsumed: (bytes: number) => void;
    onCancel: () => void;
    /** The reader took the last chunk after the end. */
    onClosed?: () => void;
  }) {
    this.onConsumed = callbacks.onConsumed;
    this.stream = new ReadableStream<Uint8Array>(
      {
        pull: async controller => {
          while (this.buffered === 0 && !this.ended && this.failure === null) {
            await new Promise<void>(resolve => {
              this.waiter = resolve;
            });
          }
          if (this.failure !== null) {
            controller.error(this.failure);
            return;
          }
          if (this.buffered === 0) {
            this.release();
            controller.close();
            callbacks.onClosed?.();
            return;
          }
          let chunk: Uint8Array;
          if (this.direct !== null) {
            const direct = this.direct;
            const bytes = Math.min(direct.byteLength, PREVIEW_TUNNEL_DATA_MAX_BYTES);
            if (bytes === direct.byteLength) {
              this.direct = null;
              chunk = direct;
            } else {
              this.direct = direct.subarray(bytes);
              chunk = direct.subarray(0, bytes);
            }
          } else {
            const buffer = this.buffer;
            if (buffer === null) throw new Error('Preview body has no receive storage');
            const bytes = Math.min(
              this.queuedBytes,
              PREVIEW_TUNNEL_DATA_MAX_BYTES,
              buffer.length - this.readOffset
            );
            chunk = buffer.slice(this.readOffset, this.readOffset + bytes);
            this.readOffset = (this.readOffset + bytes) % buffer.length;
            this.queuedBytes -= bytes;
            // Keep the storage for the life of the body, so a reader that keeps up
            // does not allocate a new window for each frame.
            if (this.queuedBytes === 0) this.readOffset = 0;
          }
          controller.enqueue(chunk);
          this.consume(chunk.byteLength);
        },
        cancel: () => {
          this.ended = true;
          this.release();
          callbacks.onCancel();
        },
      },
      { highWaterMark: 0 }
    );
  }

  get buffered(): number {
    return this.queuedBytes + (this.direct?.byteLength ?? 0);
  }

  /** Queues a chunk; false when it would exceed the window, which is a protocol violation. */
  push(chunk: Uint8Array): boolean {
    if (this.ended || this.failure !== null) return true;
    if (this.buffered + chunk.byteLength > PREVIEW_TUNNEL_WINDOW_BYTES) return false;
    if (chunk.byteLength === 0) return true;
    // A reader that is already waiting takes the frame without receive storage.
    if (this.waiter !== null && this.buffered === 0) {
      this.direct = chunk;
      this.wake();
      return true;
    }
    // Coalesce frames so one-byte DATA cannot retain one object per byte.
    const buffer = this.ensureCapacity(this.queuedBytes + chunk.byteLength);
    const writeOffset = (this.readOffset + this.queuedBytes) % buffer.length;
    const firstBytes = Math.min(chunk.byteLength, buffer.length - writeOffset);
    buffer.set(chunk.subarray(0, firstBytes), writeOffset);
    buffer.set(chunk.subarray(firstBytes), 0);
    this.queuedBytes += chunk.byteLength;
    this.wake();
    return true;
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  /** Errors the body for its reader, so a dropped stream never looks like a clean end. */
  fail(error: Error): void {
    // A body that already ended is complete; its reader keeps the queued data.
    if (this.ended) return;
    this.failure ??= error;
    this.release();
    this.wake();
  }

  private consume(bytes: number): void {
    this.consumedBytes += bytes;
    if (this.consumedBytes < PREVIEW_TUNNEL_CREDIT_BATCH_BYTES) return;
    const consumed = this.consumedBytes;
    this.consumedBytes = 0;
    this.onConsumed(consumed);
  }

  private ensureCapacity(required: number): Uint8Array {
    const current = this.buffer;
    if (current !== null && current.length >= required) return current;
    let capacity = current?.length ?? PREVIEW_TUNNEL_INITIAL_BUFFER_BYTES;
    while (capacity < required) {
      capacity = Math.min(capacity * 2, PREVIEW_TUNNEL_WINDOW_BYTES);
    }
    const grown = new Uint8Array(capacity);
    if (current !== null && this.queuedBytes > 0) {
      const first = Math.min(this.queuedBytes, current.length - this.readOffset);
      grown.set(current.subarray(this.readOffset, this.readOffset + first), 0);
      if (first < this.queuedBytes) {
        grown.set(current.subarray(0, this.queuedBytes - first), first);
      }
    }
    this.buffer = grown;
    this.readOffset = 0;
    return grown;
  }

  private release(): void {
    this.buffer = null;
    this.readOffset = 0;
    this.queuedBytes = 0;
    this.direct = null;
    this.consumedBytes = 0;
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }
}

/**
 * Sends a body as data frames within the credit of `gate`. It cancels the
 * source when sending fails; the caller sends the end or reset frame.
 */
export async function pumpBody(
  body: ReadableStream<Uint8Array>,
  gate: CreditGate,
  sendData: (chunk: Uint8Array) => void
): Promise<void> {
  const reader = body.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      const chunk = next.value;
      for (let offset = 0; offset < chunk.byteLength; offset += PREVIEW_TUNNEL_DATA_MAX_BYTES) {
        const part = chunk.subarray(
          offset,
          Math.min(offset + PREVIEW_TUNNEL_DATA_MAX_BYTES, chunk.byteLength)
        );
        await gate.take(part.byteLength);
        sendData(part);
      }
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
