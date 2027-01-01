export type LookupGeneration = { epoch: number; generation: number };

/**
 * Per-key lookup generations so a slower, older lookup cannot overwrite a newer cached
 * decision or repopulate a cache that was invalidated while it was in flight. The map is
 * bounded; overflowing it resets the map and advances the epoch to invalidate every token.
 */
export class KeyedLookupGenerations {
  private readonly generations = new Map<string, number>();
  private nextGeneration = 0;
  private epoch = 0;

  constructor(private readonly maxKeys: number) {}

  begin(key: string): LookupGeneration {
    return this.record(key);
  }

  invalidate(key: string): void {
    this.record(key);
  }

  clear(): void {
    this.epoch += 1;
    this.generations.clear();
  }

  isCurrent(key: string, token: LookupGeneration): boolean {
    return token.epoch === this.epoch && this.generations.get(key) === token.generation;
  }

  private record(key: string): LookupGeneration {
    if (!this.generations.has(key) && this.generations.size >= this.maxKeys) {
      this.epoch += 1;
      this.generations.clear();
    }
    this.nextGeneration += 1;
    this.generations.set(key, this.nextGeneration);
    return { epoch: this.epoch, generation: this.nextGeneration };
  }
}
