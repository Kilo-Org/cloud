export type KFactoryBlobDeleteOptions = {
  signal?: AbortSignal;
};

export type KFactoryBlobStore = {
  put(key: string, text: string): Promise<void>;
  get(key: string): Promise<ReadableStream<Uint8Array> | null>;
  delete(key: string, options?: KFactoryBlobDeleteOptions): Promise<void>;
};

/** Deterministic store/OIDC configuration failure, not a transient Blob outage. */
export class KFactoryBlobConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KFactoryBlobConfigurationError';
  }
}
