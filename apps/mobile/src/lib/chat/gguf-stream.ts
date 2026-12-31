/**
 * Collects streamed answer or reasoning text while keeping per-token work
 * linear. Raw tokens are deltas: they append in O(1) without copying or
 * rescanning the text already emitted. Cumulatively parsed snapshots are only
 * accepted when they strictly extend what was emitted, so a parser revision
 * never takes back or duplicates a delta.
 */
export class DeltaAccumulator {
  private chunks: string[] = [];
  private joined: string | undefined = undefined;
  private length = 0;
  private work = 0;

  /** Characters already emitted for this channel. */
  get emittedLength(): number {
    return this.length;
  }

  /**
   * Character work performed accepting text. Delta appends cost only their own
   * length; a cumulative snapshot joins and scans the prefix once.
   */
  get workCount(): number {
    return this.work;
  }

  /** Emits a raw token delta and records it as a chunk, in O(1). */
  appendDelta(text: string): string {
    if (text.length === 0) {
      return '';
    }
    this.chunks.push(text);
    this.length += text.length;
    this.joined = undefined;
    this.work += text.length;
    return text;
  }

  /**
   * Accepts a cumulative snapshot only when it is strictly longer and starts
   * with everything already emitted. Returns only the unseen suffix.
   */
  acceptSnapshot(text: string): string {
    if (text.length <= this.length) {
      return '';
    }
    const current = this.materialize();
    this.work += text.length;
    if (!text.startsWith(current)) {
      return '';
    }
    const suffix = text.slice(this.length);
    this.chunks = [text];
    this.joined = text;
    this.length = text.length;
    return suffix;
  }

  /** Joins accepted chunks at most once per unchanged stream. */
  private materialize(): string {
    if (this.joined === undefined) {
      this.work += this.length;
      this.joined = this.chunks.join('');
    }
    return this.joined;
  }
}
