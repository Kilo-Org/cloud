import {
  PREVIEW_TUNNEL_DATA_MAX_BYTES,
  PREVIEW_TUNNEL_FRAME_HEADER_BYTES,
  PREVIEW_TUNNEL_WINDOW_BYTES,
} from './preview-tunnel-protocol.js';

/** Initial receive ring capacity; it grows geometrically up to one window. */
const INITIAL_RING_BYTES = 4 * 1024;

/**
 * Credit is coalesced until half the window is consumed, leaving enough
 * headroom below the window for a sender blocked mid-frame to be unblocked by
 * draining buffered data.
 */
export const PREVIEW_TUNNEL_CREDIT_THRESHOLD_BYTES = Math.floor(PREVIEW_TUNNEL_WINDOW_BYTES / 2);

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

/**
 * The receiver's body: chunks wait here until the consumer reads, and the
 * credit for a chunk goes back when the consumer takes it. It never holds more
 * than one window, because more is a protocol violation.
 */
export class InboundBody {
  readonly stream: ReadableStream<Uint8Array>;
  private buffer: Uint8Array | null = null;
  private single: Uint8Array | null = null;
  private readOffset = 0;
  private queuedBytes = 0;
  private pendingCredit = 0;
  private waiter: (() => void) | null = null;
  private ended = false;
  private failure: Error | null = null;

  constructor(
    private readonly callbacks: {
      onConsumed: (bytes: number) => void;
      onCancel: () => void;
      /** The reader took the last chunk after the end. */
      onClosed?: () => void;
    }
  ) {
    this.stream = new ReadableStream<Uint8Array>(
      {
        pull: async controller => {
          while (this.queuedBytes === 0 && !this.ended && this.failure === null) {
            await new Promise<void>(resolve => {
              this.waiter = resolve;
            });
          }
          if (this.failure !== null) {
            controller.error(this.failure);
            return;
          }
          if (this.queuedBytes === 0) {
            this.release();
            controller.close();
            this.callbacks.onClosed?.();
            return;
          }
          const chunk = this.take();
          controller.enqueue(chunk);
          this.recordConsumed(chunk.byteLength);
        },
        cancel: () => {
          this.ended = true;
          this.release();
          this.callbacks.onCancel();
        },
      },
      { highWaterMark: 0 }
    );
  }

  get buffered(): number {
    return this.queuedBytes;
  }

  /** Queues a chunk; false when it would exceed the window, which is a protocol violation. */
  push(chunk: Uint8Array): boolean {
    if (this.ended || this.failure !== null) return true;
    const length = chunk.byteLength;
    if (this.queuedBytes + length > PREVIEW_TUNNEL_WINDOW_BYTES) return false;
    if (length === 0) return true;
    if (this.queuedBytes === 0 && length <= PREVIEW_TUNNEL_DATA_MAX_BYTES) {
      // Decoded frames are freshly owned views whose backing ArrayBuffer is
      // exactly the frame header plus payload. Take ownership of those
      // directly; copy every other chunk so caller mutations and oversized
      // backing buffers are never retained.
      const isDecodedFrame =
        chunk.byteOffset === PREVIEW_TUNNEL_FRAME_HEADER_BYTES &&
        chunk.buffer.byteLength === length + PREVIEW_TUNNEL_FRAME_HEADER_BYTES;
      this.single = isDecodedFrame ? chunk : new Uint8Array(chunk);
      this.queuedBytes = length;
      this.wake();
      return true;
    }
    if (this.single !== null) {
      const single = this.single;
      this.single = null;
      const buffer = InboundBody.allocateRing(single.byteLength + length);
      buffer.set(single, 0);
      buffer.set(chunk, single.byteLength);
      this.buffer = buffer;
      this.readOffset = 0;
      this.queuedBytes += length;
      this.wake();
      return true;
    }
    // Coalesce frames so one-byte DATA cannot retain one object per byte.
    let buffer = this.buffer;
    if (buffer === null) {
      buffer = InboundBody.allocateRing(length);
      buffer.set(chunk, 0);
      this.buffer = buffer;
      this.readOffset = 0;
    } else if (buffer.length < this.queuedBytes + length) {
      buffer = this.growRing(buffer, this.queuedBytes + length);
      buffer.set(chunk, this.queuedBytes);
      this.buffer = buffer;
      this.readOffset = 0;
    } else {
      const writeOffset = (this.readOffset + this.queuedBytes) % buffer.length;
      const firstBytes = Math.min(length, buffer.length - writeOffset);
      buffer.set(chunk.subarray(0, firstBytes), writeOffset);
      if (firstBytes < length) buffer.set(chunk.subarray(firstBytes), 0);
    }
    this.queuedBytes += length;
    this.wake();
    return true;
  }

  end(): void {
    this.ended = true;
    this.pendingCredit = 0;
    this.wake();
  }

  /** Errors the body for its reader, so a dropped stream never looks like a clean end. */
  fail(error: Error): void {
    // A body that already ended is complete; its reader keeps the queued data.
    if (this.ended) return;
    this.failure ??= error;
    this.pendingCredit = 0;
    this.release();
    this.wake();
  }

  private take(): Uint8Array {
    if (this.single !== null) {
      const chunk = this.single;
      this.single = null;
      this.queuedBytes = 0;
      return chunk;
    }
    const buffer = this.buffer;
    if (buffer === null) throw new Error('Preview body has no receive storage');
    const bytes = Math.min(
      this.queuedBytes,
      PREVIEW_TUNNEL_DATA_MAX_BYTES,
      buffer.length - this.readOffset
    );
    const chunk = buffer.slice(this.readOffset, this.readOffset + bytes);
    this.readOffset = (this.readOffset + bytes) % buffer.length;
    this.queuedBytes -= bytes;
    if (this.queuedBytes === 0) {
      // Free an on-demand ring once its backlog drains so idle streams do not
      // retain the grown buffer.
      this.buffer = null;
      this.readOffset = 0;
    }
    return chunk;
  }

  private recordConsumed(bytes: number): void {
    if (this.ended || this.failure !== null) return;
    this.pendingCredit += bytes;
    if (this.pendingCredit < PREVIEW_TUNNEL_CREDIT_THRESHOLD_BYTES) return;
    const granted = this.pendingCredit;
    this.pendingCredit = 0;
    this.callbacks.onConsumed(granted);
  }

  private static allocateRing(required: number): Uint8Array {
    let capacity = INITIAL_RING_BYTES;
    while (capacity < required) {
      capacity = Math.min(capacity * 2, PREVIEW_TUNNEL_WINDOW_BYTES);
    }
    return new Uint8Array(capacity);
  }

  private growRing(buffer: Uint8Array, needed: number): Uint8Array {
    let capacity = buffer.length;
    while (capacity < needed) {
      capacity = Math.min(capacity * 2, PREVIEW_TUNNEL_WINDOW_BYTES);
    }
    const next = new Uint8Array(capacity);
    const firstBytes = Math.min(this.queuedBytes, buffer.length - this.readOffset);
    next.set(buffer.subarray(this.readOffset, this.readOffset + firstBytes), 0);
    if (firstBytes < this.queuedBytes) {
      next.set(buffer.subarray(0, this.queuedBytes - firstBytes), firstBytes);
    }
    return next;
  }

  private release(): void {
    this.buffer = null;
    this.single = null;
    this.readOffset = 0;
    this.queuedBytes = 0;
    this.pendingCredit = 0;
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
