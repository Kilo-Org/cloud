export type TerminalSize = { cols: number; rows: number };

/** Where the current geometry must be sent, as read from the connection. */
export type TerminalResizeTarget = { ptyId: string | null; socketOpen: boolean };

const RESIZE_DEBOUNCE_MS = 150;

const sameSize = (a: TerminalSize | null, b: TerminalSize | null): boolean =>
  a !== null && b !== null && a.cols === b.cols && a.rows === b.rows;

/**
 * The geometry the view reports and the geometry the pty has confirmed.
 *
 * A resize is debounced, coalesced while another is in flight, and remembered
 * as applied only after the Worker accepts it, so a dropped request is retried
 * on the next geometry or socket open.
 */
export class TerminalResize {
  private geometry: TerminalSize | null = null;
  private applied: TerminalSize | null = null;
  private inFlight: TerminalSize | null = null;
  private deferred = false;
  private requestId = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly resize: (input: {
    ptyId: string;
    cols: number;
    rows: number;
  }) => Promise<boolean>;
  private readonly target: () => TerminalResizeTarget;

  constructor(
    resize: (input: { ptyId: string; cols: number; rows: number }) => Promise<boolean>,
    target: () => TerminalResizeTarget
  ) {
    this.resize = resize;
    this.target = target;
  }

  get size(): TerminalSize | null {
    return this.geometry;
  }

  /** The view reported a new geometry; a pty that exists follows it. */
  setSize(cols: number, rows: number): void {
    if (this.geometry?.cols === cols && this.geometry.rows === rows) {
      if (this.timer === null && this.inFlight === null && this.pendingTarget() !== null) {
        this.schedule();
      }
      return;
    }
    this.geometry = { cols, rows };
    this.schedule();
  }

  /** A pty was created at this geometry; it needs no matching resize. */
  created(size: TerminalSize | null): void {
    this.applied = size;
  }

  /** A socket opened; send any geometry the pty has not confirmed. */
  socketOpened(): void {
    this.flush();
  }

  /** Drop a scheduled resize, as when the socket closes or is replaced. */
  cancelPending(): void {
    clearTimeout(this.timer ?? undefined);
    this.timer = null;
  }

  /** The pty is gone; forget its geometry and drop any pending resize. */
  reset(): void {
    this.applied = null;
    this.cancelPending();
    this.invalidate();
  }

  private pendingTarget(): { ptyId: string; size: TerminalSize } | null {
    const { ptyId, socketOpen } = this.target();
    if (
      !socketOpen ||
      ptyId === null ||
      this.geometry === null ||
      sameSize(this.applied, this.geometry)
    ) {
      return null;
    }
    return { ptyId, size: this.geometry };
  }

  private schedule(): void {
    this.cancelPending();
    if (this.pendingTarget() === null) {
      return;
    }
    this.timer = setTimeout(() => {
      this.flush();
    }, RESIZE_DEBOUNCE_MS);
  }

  private flush(): void {
    this.cancelPending();
    const target = this.pendingTarget();
    if (target === null) {
      return;
    }
    if (this.inFlight !== null) {
      this.deferred = true;
      return;
    }
    this.requestId += 1;
    const request = this.requestId;
    this.inFlight = target.size;
    this.deferred = false;
    void this.confirm(request, target.ptyId, target.size);
  }

  private async confirm(request: number, ptyId: string, size: TerminalSize): Promise<void> {
    let confirmed = false;
    try {
      confirmed = await this.resize({ ptyId, cols: size.cols, rows: size.rows });
    } catch {
      confirmed = false;
    }
    if (request !== this.requestId || this.target().ptyId !== ptyId) {
      return;
    }
    this.inFlight = null;
    if (confirmed) {
      this.applied = size;
    }
    const deferred = this.deferred;
    this.deferred = false;
    if (deferred || (confirmed && !sameSize(this.applied, this.geometry))) {
      this.schedule();
    }
  }

  private invalidate(): void {
    this.requestId += 1;
    this.inFlight = null;
    this.deferred = false;
  }
}
