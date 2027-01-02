export type KFactoryBlobStore = {
  /** Stable identity for a logical blob namespace shared across store instances. */
  readonly namespace?: string;
  put(key: string, text: string): Promise<void>;
  get(key: string): Promise<ReadableStream<Uint8Array> | null>;
  delete(key: string): Promise<void>;
};
