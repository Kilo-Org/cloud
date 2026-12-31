export type BoundedBatchPipelineOptions<Batch, Prepared> = {
  prepare: (batch: Batch) => Promise<Prepared>;
  upsert: (prepared: Prepared) => Promise<unknown>;
};

/**
 * Overlaps preparation of the next batch with the previous batch's upsert.
 * At most one batch is preparing and one batch is upserting at a time, and
 * upserts start in submission order after the previous upsert settles.
 */
export class BoundedBatchPipeline<Batch, Prepared> {
  private pendingUpsert: Promise<unknown> | undefined;
  private failure: { error: unknown } | undefined;
  private readonly options: BoundedBatchPipelineOptions<Batch, Prepared>;

  constructor(options: BoundedBatchPipelineOptions<Batch, Prepared>) {
    this.options = options;
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure.error;
  }

  async submit(batch: Batch): Promise<void> {
    this.throwIfFailed();
    const prepared = await this.options.prepare(batch);
    this.throwIfFailed();
    const previous = this.pendingUpsert;
    if (previous) await previous;
    const upsert = this.options.upsert(prepared);
    this.pendingUpsert = upsert;
    void upsert.catch(error => {
      if (!this.failure) this.failure = { error };
    });
  }

  /** Waits for the last upsert and surfaces any failure from started work. */
  async drain(): Promise<void> {
    const pending = this.pendingUpsert;
    this.pendingUpsert = undefined;
    if (pending) await pending;
    this.throwIfFailed();
  }

  /** Waits for already-started work without replacing the caller's error. */
  async settle(): Promise<void> {
    const pending = this.pendingUpsert;
    this.pendingUpsert = undefined;
    if (!pending) return;
    try {
      await pending;
    } catch (error) {
      if (!this.failure) this.failure = { error };
    }
  }
}
