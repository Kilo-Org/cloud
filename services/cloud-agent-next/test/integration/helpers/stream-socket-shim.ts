import { SELF } from 'cloudflare:test';

export type ShimSocket = {
  url: string;
  messageCount: number;
  closed: boolean;
  /** Test-only: report an unexpected transport drop, as a lost socket does. */
  drop: () => void;
};

/**
 * The transport builds its socket from the global `WebSocket` and speaks the
 * browser property API (`onopen`/`onmessage`/`onclose`). The workers pool has
 * no client transport back to the test Worker, so this shim forwards each
 * socket to the session's real `/stream` route through `SELF.fetch` and adapts
 * the upgraded half back to that property API.
 *
 * Every parameter the transport sent is forwarded to the worker route, so a new
 * or renamed stream parameter cannot be dropped silently by this shim. Only the
 * ticket is dropped: the route here does not read it.
 *
 * `open: false` leaves every socket connecting forever, so the transport never
 * reaches its connect hooks and no frame ever crosses: a case that asserts what
 * a snapshot page alone delivers uses it.
 */
export function installSocketShim(options: { sessionId: string; userId: string; open?: boolean }) {
  const sockets: ShimSocket[] = [];
  const real = globalThis.WebSocket;

  class ShimWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    readyState = 0;
    readonly url: string;
    readonly record: ShimSocket;
    private wire: { close: () => void; accept: () => void } | null = null;
    private closed = false;

    constructor(url: string | URL) {
      this.url = String(url);
      this.record = {
        url: this.url,
        messageCount: 0,
        closed: false,
        drop: () => this.drop(),
      };
      sockets.push(this.record);
      if (options.open !== false) void this.open();
    }

    private async open(): Promise<void> {
      const requested = new URL(this.url);
      const target = new URL('http://worker.test/stream');
      target.searchParams.set('sessionId', options.sessionId);
      target.searchParams.set('userId', options.userId);
      for (const [key, value] of requested.searchParams)
        if (key !== 'ticket') target.searchParams.append(key, value);
      try {
        const response = await SELF.fetch(target.toString(), {
          headers: { Upgrade: 'websocket' },
        });
        if (response.status !== 101 || !response.webSocket)
          throw new Error(`Unexpected stream upgrade: ${response.status}`);
        const wire = response.webSocket;
        if (this.closed) {
          wire.accept();
          wire.close();
          return;
        }
        wire.addEventListener('message', event => {
          this.record.messageCount += 1;
          this.onmessage?.({ data: event.data as unknown } as MessageEvent);
        });
        wire.accept();
        this.wire = wire;
        this.readyState = ShimWebSocket.OPEN;
        this.onopen?.(new Event('open'));
      } catch (error) {
        // A socket that never opened must surface as an unexpected close, so a
        // broken route fails the wait instead of hanging the transport.
        this.record.closed = true;
        this.closed = true;
        this.onerror?.({ error } as unknown as Event);
        this.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
      }
    }

    close(): void {
      if (this.closed) return;
      this.closed = true;
      this.readyState = ShimWebSocket.CLOSED;
      this.record.closed = true;
      this.wire?.close();
      this.wire = null;
    }

    private drop(): void {
      if (this.closed) return;
      this.closed = true;
      this.readyState = ShimWebSocket.CLOSED;
      this.record.closed = true;
      this.wire?.close();
      this.wire = null;
      this.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
    }
  }

  Object.assign(globalThis, { WebSocket: ShimWebSocket });
  if (globalThis.WebSocket !== (ShimWebSocket as unknown)) {
    Object.assign(globalThis, { WebSocket: real });
    throw new Error('The test runtime did not accept the WebSocket shim');
  }
  return {
    sockets,
    restore(): void {
      Object.assign(globalThis, { WebSocket: real });
    },
  };
}
