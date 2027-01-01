import {
  PREVIEW_TUNNEL_DATA_MAX_BYTES,
  PREVIEW_TUNNEL_WINDOW_BYTES,
  previewResponseHasNoBody,
  type PreviewTunnelFrame,
  type PreviewTunnelHead,
  type PreviewTunnelResetCode,
} from '../shared/preview-tunnel-protocol.js';
import {
  CreditGate,
  InboundBody,
  PREVIEW_TUNNEL_CREDIT_THRESHOLD_BYTES,
} from '../shared/preview-tunnel-stream.js';
import { failureForReset, type PreviewTunnelFailure } from './failures.js';
import { AckWait, type TunnelPort, type TunnelStream } from './tunnel-state.js';
import {
  nextUtsLivenessAlarm,
  utsSocketAuthorizationExpired,
  utsSocketLiveness,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
} from '../uts-socket-revocation.js';

export type HttpStreamHead =
  | { ok: true; response: Response }
  | { ok: false; failure: PreviewTunnelFailure };

function streamClosed(): Error {
  return new Error('Preview stream closed');
}

/**
 * Response credit is coalesced until half the window is consumed, leaving
 * enough headroom below the window for a sender blocked mid-frame to be
 * unblocked by draining buffered data.
 */
export const PREVIEW_TUNNEL_RESPONSE_CREDIT_THRESHOLD_BYTES = PREVIEW_TUNNEL_CREDIT_THRESHOLD_BYTES;

type RequestBodySink = {
  takeRequestCredit(bytes: number): Promise<void>;
  sendRequestData(bytes: Uint8Array): boolean;
  sendRequestEnd(): boolean;
  /** Resets the stream and settles its acknowledgement immediately. */
  failRequestBody(): void;
  /** Registers the pipeline teardown to run when the stream stops accepting request bytes. */
  setRequestBodyAbort(abort: (() => void) | null): void;
};

/** The longest delay setTimeout accepts without overflowing a signed 32-bit timer. */
const MAX_TIMER_DELAY_MS = 0x7fff_ffff;

export type HttpStreamAuthorization = {
  record: UtsSocketRecord;
  check: UtsSocketRevocationChecker;
};

export type HttpStreamOptions = {
  /** The stream ends when this moment is reached; timers re-arm past the 32-bit bound. */
  expiresAtMs?: number;
  /** Called once on expiry so the caller can abort the request body pipeline. */
  onExpired?: () => void;
  /** Parent authorization checked in the existing response body and timer lifecycle. */
  authorization?: HttpStreamAuthorization;
};

/**
 * One HTTP request on the tunnel. The request body goes out within the
 * wrapper's credit. The response body waits in an `InboundBody`, and its
 * credit goes back when the browser reads. The stream keeps its slot until the
 * browser has the whole body, so the Durable Object holds at most one window
 * for each slot.
 */
export class HttpTunnelStream implements TunnelStream {
  readonly ack = new AckWait();
  private readonly gate = new CreditGate();
  private readonly head: Promise<HttpStreamHead>;
  private readonly expiresAtMs: number | undefined;
  private readonly onExpired: (() => void) | undefined;
  private readonly authorization: HttpStreamAuthorization | null;
  private readonly authState: UtsSocketLivenessState | null;
  private authInFlight: Promise<string | null> | null = null;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private resolveHead!: (head: HttpStreamHead) => void;
  private headSettled = false;
  private headSeen = false;
  private body: InboundBody | null = null;
  private ended = false;
  private done = false;
  private backstop: ReturnType<typeof setTimeout> | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private releaseSlot: (() => void) | null = null;
  private requestBodyAbort: (() => void) | null = null;

  constructor(
    readonly id: number,
    private readonly tunnel: TunnelPort,
    private readonly method: string,
    options: HttpStreamOptions = {}
  ) {
    this.head = new Promise(resolve => {
      this.resolveHead = resolve;
    });
    this.expiresAtMs = options.expiresAtMs;
    this.onExpired = options.onExpired;
    this.authorization = options.authorization ?? null;
    this.authState =
      this.authorization === null ? null : utsSocketLiveness(this.authorization.record);
    this.armExpiry();
  }

  get finished(): boolean {
    return this.done;
  }

  headResult(): Promise<HttpStreamHead> {
    return this.head;
  }

  /** The stream keeps the request's slot from now on and frees it when it ends. */
  adoptSlot(release: () => void): void {
    if (this.done) release();
    else this.releaseSlot = release;
  }

  startHeadBackstop(ms: number): void {
    if (this.done || this.headSeen) return;
    this.backstop = setTimeout(() => {
      this.backstop = null;
      if (this.done || this.headSeen) return;
      this.tunnel.send({ type: 'reset', stream: this.id, code: 'cancelled' });
      this.failLocally('timeout');
    }, ms);
  }

  takeRequestCredit(bytes: number): Promise<void> {
    return this.gate.take(bytes);
  }

  sendRequestData(bytes: Uint8Array): boolean {
    if (this.expiredOrExpire()) return false;
    if (this.done) return false;
    return this.tunnel.send({ type: 'data', stream: this.id, bytes });
  }

  sendRequestEnd(): boolean {
    if (this.expiredOrExpire()) return false;
    if (this.done) return false;
    return this.tunnel.send({ type: 'end', stream: this.id });
  }

  failRequestBody(): void {
    if (this.done) return;
    this.tunnel.send({ type: 'reset', stream: this.id, code: 'cancelled' });
    this.ack.fail();
    this.failLocally('unavailable');
  }

  setRequestBodyAbort(abort: (() => void) | null): void {
    this.requestBodyAbort = abort;
    if (abort !== null && this.done) this.closeRequestBody();
  }

  onFrame(frame: PreviewTunnelFrame): string | null {
    if (this.expiredOrExpire()) return null;
    this.ack.ack();
    switch (frame.type) {
      case 'credit':
        return this.gate.grant(frame.bytes) ? null : 'Preview tunnel credit is over the window';
      case 'head':
        return this.onHead(frame.head);
      case 'data':
        if (this.body === null || this.ended) return 'Preview tunnel data has no open body';
        return this.body.push(frame.bytes) ? null : 'Preview tunnel data is over the credit';
      case 'end':
        return this.onEnd();
      case 'reset':
        this.onReset(frame.code);
        return null;
      default:
        return 'Preview tunnel frame does not match an HTTP stream';
    }
  }

  fail(): void {
    this.ack.fail();
    this.failLocally('unavailable');
  }

  private onHead(head: PreviewTunnelHead): string | null {
    if (this.headSeen) return 'Preview tunnel head is repeated';
    this.headSeen = true;
    this.clearBackstop();
    let headers: Headers;
    try {
      headers = new Headers(head.headers);
    } catch {
      // The dev server sent a header that a Worker response cannot carry.
      this.tunnel.send({ type: 'reset', stream: this.id, code: 'bad_response' });
      this.failLocally('bad_response');
      return null;
    }
    if (previewResponseHasNoBody(this.method, head.status)) {
      this.settleHead({ ok: true, response: new Response(null, { status: head.status, headers }) });
      this.finish();
      return null;
    }
    const body = new InboundBody({
      onConsumed: bytes => {
        if (this.done) return;
        this.tunnel.send({ type: 'credit', stream: this.id, bytes });
      },
      onCancel: () => {
        if (this.done) return;
        if (!this.ended) this.tunnel.send({ type: 'reset', stream: this.id, code: 'cancelled' });
        this.finish();
      },
      onClosed: () => this.finish(),
      ...(this.expiresAtMs === undefined && this.authState === null
        ? {}
        : {
            beforeRead: () => this.authBeforeRead(),
            onAuthorizationFailure: (reason: string) => this.failAuthorization(reason),
          }),
    });
    this.body = body;
    this.armAuthTimer();
    this.settleHead({
      ok: true,
      response: new Response(body.stream, { status: head.status, headers }),
    });
    return null;
  }

  private onEnd(): string | null {
    if (this.body === null || this.ended) return 'Preview tunnel end has no open body';
    this.ended = true;
    this.body.end();
    return null;
  }

  private onReset(code: PreviewTunnelResetCode): void {
    this.closeRequestBody();
    if (this.ended) return;
    this.settleHead({ ok: false, failure: failureForReset(code) });
    this.body?.fail(new Error('The preview server reset the stream'));
    this.finish();
  }

  private failLocally(failure: PreviewTunnelFailure): void {
    if (this.ended && this.body !== null) {
      // A completed response still owns its slot while the browser retains its data.
      this.closeRequestBody();
      return;
    }
    this.settleHead({ ok: false, failure });
    this.body?.fail(streamClosed());
    this.finish();
  }

  private settleHead(head: HttpStreamHead): void {
    if (this.headSettled) return;
    this.headSettled = true;
    this.resolveHead(head);
  }

  private clearBackstop(): void {
    if (this.backstop === null) return;
    clearTimeout(this.backstop);
    this.backstop = null;
  }

  private armExpiry(): void {
    const expiresAtMs = this.expiresAtMs;
    if (this.done || expiresAtMs === undefined) return;
    const delay = expiresAtMs - Date.now();
    this.expiryTimer = setTimeout(
      () => {
        this.expiryTimer = null;
        if (this.done) return;
        if (expiresAtMs > Date.now()) {
          this.armExpiry();
          return;
        }
        this.expire();
      },
      Math.min(Math.max(delay, 0), MAX_TIMER_DELAY_MS)
    );
  }

  private clearExpiry(): void {
    if (this.expiryTimer === null) return;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
  }

  private expiredOrExpire(): boolean {
    if (this.expiresAtMs === undefined || this.expiresAtMs > Date.now()) return false;
    this.expire();
    return true;
  }

  private expire(): void {
    if (this.done) return;
    if (!this.ended) this.tunnel.send({ type: 'reset', stream: this.id, code: 'cancelled' });
    this.onExpired?.();
    this.ack.fail();
    this.settleHead({ ok: false, failure: 'expired' });
    this.body?.fail(new Error('Preview session expired'), true);
    this.finish();
  }

  private authBlockedReason(now: number): string | null {
    const state = this.authState;
    if (state === null || state.utsSid === undefined) return null;
    if (utsSocketAuthorizationExpired(state, now)) return 'Session expired';
    if (utsSocketUncheckedGap(state, now)) return 'Session revalidation required';
    return null;
  }

  private authBeforeRead(): string | null | Promise<string | null> {
    if (this.expiresAtMs !== undefined && this.expiresAtMs <= Date.now()) {
      return 'Preview session expired';
    }
    const state = this.authState;
    if (state === null || state.utsSid === undefined) return null;
    const now = Date.now();
    const blocked = this.authBlockedReason(now);
    if (blocked !== null) return blocked;
    if (this.authInFlight !== null) {
      return this.authInFlight.then(reason => reason ?? this.authBlockedReason(Date.now()));
    }
    if (!utsSocketRecheckDue(state, now)) return null;
    return this.startAuthCheck().then(reason => reason ?? this.authBlockedReason(Date.now()));
  }

  private startAuthCheck(): Promise<string | null> {
    if (this.authInFlight !== null) return this.authInFlight;
    const state = this.authState;
    const authorization = this.authorization;
    if (state === null || state.utsSid === undefined || authorization === null) {
      return Promise.resolve(null);
    }
    const pending: Promise<string | null> = Promise.resolve()
      .then(() => authorization.check(authorization.record))
      .catch((): UtsSocketRevocationOutcome => 'unavailable')
      .then(outcome => {
        if (this.done) return null;
        const confirmedAt = Date.now();
        if (utsSocketAuthorizationExpired(state, confirmedAt)) return 'Session expired';
        if (outcome === 'revoked') return 'Session revoked';
        if (utsSocketUncheckedGap(state, confirmedAt)) return 'Session revalidation required';
        if (outcome === 'live') {
          state.utsRevocationCheckedAt = confirmedAt;
          return null;
        }
        return 'Session check unavailable';
      })
      .finally(() => {
        if (this.authInFlight === pending) this.authInFlight = null;
      });
    this.authInFlight = pending;
    void pending.then(reason => {
      if (!this.done && reason === null) this.armAuthTimer();
    });
    return pending;
  }

  private armAuthTimer(): void {
    this.clearAuthTimer();
    const state = this.authState;
    if (this.done || state === null || state.utsSid === undefined) return;
    const now = Date.now();
    const blocked = this.authBlockedReason(now);
    if (blocked !== null) {
      this.failAuthorization(blocked);
      return;
    }
    const next = nextUtsLivenessAlarm(state);
    if (next === null) return;
    this.authTimer = setTimeout(
      () => {
        this.authTimer = null;
        if (this.done || state.utsSid === undefined) return;
        const at = Date.now();
        const reason = this.authBlockedReason(at);
        if (reason !== null) {
          this.failAuthorization(reason);
          return;
        }
        if (utsSocketRecheckDue(state, at)) {
          void this.startAuthCheck().then(result => {
            if (!this.done && result !== null) this.failAuthorization(result);
          });
          return;
        }
        this.armAuthTimer();
      },
      Math.min(Math.max(next - now, 0), MAX_TIMER_DELAY_MS)
    );
  }

  private clearAuthTimer(): void {
    if (this.authTimer === null) return;
    clearTimeout(this.authTimer);
    this.authTimer = null;
  }

  private failAuthorization(reason: string): void {
    if (this.done) return;
    if (!this.ended) this.tunnel.send({ type: 'reset', stream: this.id, code: 'cancelled' });
    this.onExpired?.();
    this.ack.fail();
    const failure =
      reason === 'Session expired' || reason === 'Preview session expired'
        ? 'expired'
        : 'unavailable';
    this.settleHead({ ok: false, failure });
    this.body?.fail(new Error(reason), true);
    this.finish();
  }

  private finish(): void {
    if (this.done) return;
    this.done = true;
    this.clearBackstop();
    this.clearExpiry();
    this.clearAuthTimer();
    this.authInFlight = null;
    this.settleHead({ ok: false, failure: 'unavailable' });
    this.closeRequestBody();
    this.tunnel.finish(this.id);
    const release = this.releaseSlot;
    this.releaseSlot = null;
    release?.();
  }

  private closeRequestBody(): void {
    this.gate.fail(streamClosed());
    const abort = this.requestBodyAbort;
    this.requestBodyAbort = null;
    abort?.();
  }
}

/**
 * Pumps one HTTP request body over whichever stream attempt is currently
 * attached. Data and end frames go out as soon as the initial receive window
 * allows, before the wrapper's acknowledgement. While the first attempt is
 * unacknowledged, at most one window of sent chunks is kept so a dead-tunnel
 * retry can replay them without losing bytes.
 */
export class RequestBodyPipeline {
  private started = false;
  private sink: RequestBodySink | null = null;
  private activeSink: RequestBodySink | null = null;
  private abortSink: RequestBodySink | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private sinkWaiters: Array<() => void> = [];
  /** Coalesced bytes sent before the first acknowledgement, capped at one window. */
  private replay: Uint8Array | null = null;
  private replayBytes = 0;
  private buffering = true;
  private endSent = false;
  private aborted = false;
  private errored = false;

  constructor(private readonly body: ReadableStream<Uint8Array> | null) {}

  attach(sink: RequestBodySink): void {
    if (this.aborted || this.errored) {
      sink.failRequestBody();
      return;
    }
    if (!this.started) {
      this.started = true;
      this.activeSink = sink;
      this.sink = sink;
      this.registerAbort(sink);
      if (!this.aborted && !this.errored) void this.pump();
      return;
    }
    const replay = this.replay;
    const replayBytes = this.replayBytes;
    const endSent = this.endSent;
    this.clearReplay();
    this.buffering = false;
    this.activeSink = sink;
    this.registerAbort(sink);
    if (!this.aborted && !this.errored) {
      void this.replayAndAttach(sink, replay, replayBytes, endSent);
    }
  }

  acknowledged(): void {
    this.buffering = false;
    this.clearReplay();
  }

  detach(): void {
    this.clearAbort();
    this.sink = null;
    this.activeSink = null;
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.sink = null;
    this.activeSink = null;
    this.clearAbort();
    this.clearReplay();
    this.wakeSinkWaiters();
    const reader = this.reader;
    if (reader !== null) void reader.cancel().catch(() => undefined);
  }

  private registerAbort(sink: RequestBodySink): void {
    this.clearAbort();
    this.abortSink = sink;
    sink.setRequestBodyAbort(() => {
      if (this.abortSink !== sink) return;
      this.abort();
    });
  }

  private clearAbort(): void {
    const sink = this.abortSink;
    this.abortSink = null;
    sink?.setRequestBodyAbort(null);
  }

  private async pump(): Promise<void> {
    if (this.aborted || this.errored) return;
    if (this.body !== null) {
      const reader = this.body.getReader();
      this.reader = reader;
      try {
        for (;;) {
          const next = await reader.read();
          if (this.aborted || this.errored) return;
          if (next.done) break;
          const chunk = next.value;
          for (let offset = 0; offset < chunk.byteLength; offset += PREVIEW_TUNNEL_DATA_MAX_BYTES) {
            const part = chunk.subarray(
              offset,
              Math.min(offset + PREVIEW_TUNNEL_DATA_MAX_BYTES, chunk.byteLength)
            );
            if (!(await this.sendPart(part))) return;
          }
        }
      } catch (error) {
        await this.failBody(reader, error);
        return;
      } finally {
        if (this.reader === reader) this.reader = null;
        reader.releaseLock();
      }
    }
    if (this.aborted || this.errored) return;
    try {
      await this.sendEnd();
    } catch {
      this.failSink();
    }
  }

  private async failBody(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    error: unknown
  ): Promise<void> {
    if (this.aborted || this.errored) return;
    this.errored = true;
    const sink = this.activeSink ?? this.sink;
    this.sink = null;
    this.activeSink = null;
    this.clearAbort();
    this.clearReplay();
    sink?.failRequestBody();
    await reader.cancel(error).catch(() => undefined);
    this.wakeSinkWaiters();
  }

  private failSink(sink?: RequestBodySink | null): void {
    if (this.aborted || this.errored) return;
    this.errored = true;
    const target = sink ?? this.activeSink ?? this.sink;
    this.sink = null;
    this.activeSink = null;
    this.clearAbort();
    this.clearReplay();
    target?.failRequestBody();
    const reader = this.reader;
    if (reader !== null) void reader.cancel().catch(() => undefined);
    this.wakeSinkWaiters();
  }

  private async replayAndAttach(
    sink: RequestBodySink,
    replay: Uint8Array | null,
    replayBytes: number,
    endSent: boolean
  ): Promise<void> {
    try {
      if (replay !== null) {
        for (let offset = 0; offset < replayBytes; offset += PREVIEW_TUNNEL_DATA_MAX_BYTES) {
          const part = replay.subarray(
            offset,
            Math.min(offset + PREVIEW_TUNNEL_DATA_MAX_BYTES, replayBytes)
          );
          await sink.takeRequestCredit(part.byteLength);
          if (this.aborted || this.errored || this.activeSink !== sink) return;
          if (!sink.sendRequestData(part)) throw streamClosed();
        }
      }
      if (endSent) {
        if (this.aborted || this.errored || this.activeSink !== sink) return;
        if (!sink.sendRequestEnd()) throw streamClosed();
      }
    } catch {
      if (!this.aborted && !this.errored && this.activeSink === sink) this.failSink(sink);
      return;
    }
    if (this.aborted || this.errored || this.activeSink !== sink) return;
    this.sink = sink;
    this.wakeSinkWaiters();
  }

  private async sendPart(part: Uint8Array): Promise<boolean> {
    for (;;) {
      const sink = await this.waitForSink();
      if (sink === null) return false;
      try {
        await sink.takeRequestCredit(part.byteLength);
      } catch (error) {
        if (this.sink !== sink) continue;
        throw error;
      }
      if (this.aborted || this.errored) return false;
      if (this.sink !== sink) continue;
      if (!sink.sendRequestData(part)) throw streamClosed();
      this.remember(part);
      return true;
    }
  }

  private async sendEnd(): Promise<void> {
    for (;;) {
      const sink = await this.waitForSink();
      if (sink === null) return;
      if (this.aborted || this.errored) return;
      if (this.sink !== sink) continue;
      if (!sink.sendRequestEnd()) {
        this.failSink(sink);
        return;
      }
      this.endSent = true;
      return;
    }
  }

  private async waitForSink(): Promise<RequestBodySink | null> {
    while (this.sink === null) {
      if (this.aborted || this.errored) return null;
      await new Promise<void>(resolve => this.sinkWaiters.push(resolve));
    }
    return this.sink;
  }

  private remember(part: Uint8Array): void {
    if (!this.buffering) return;
    const total = this.replayBytes + part.byteLength;
    if (total > PREVIEW_TUNNEL_WINDOW_BYTES) return;
    let buffer = this.replay;
    if (buffer === null || buffer.byteLength < total) {
      const capacity = Math.min(
        PREVIEW_TUNNEL_WINDOW_BYTES,
        Math.max(total, (buffer?.byteLength ?? 0) * 2)
      );
      const next = new Uint8Array(capacity);
      if (buffer !== null) next.set(buffer.subarray(0, this.replayBytes));
      this.replay = next;
      buffer = next;
    }
    buffer.set(part, this.replayBytes);
    this.replayBytes = total;
  }

  private clearReplay(): void {
    this.replay = null;
    this.replayBytes = 0;
  }

  private wakeSinkWaiters(): void {
    const waiters = this.sinkWaiters;
    this.sinkWaiters = [];
    for (const wake of waiters) wake();
  }
}
