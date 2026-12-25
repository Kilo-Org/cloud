export type KFactoryBlobStore = {
  put(key: string, text: string): Promise<void>;
  get(key: string): Promise<ReadableStream<Uint8Array> | null>;
  delete(key: string, options?: { signal?: AbortSignal }): Promise<void>;
};
