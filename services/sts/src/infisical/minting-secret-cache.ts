import { MINTING_CREDENTIAL_CACHE_MS } from '../constants';

/** One credential read: its value, a secret the manager does not hold, or no usable answer. */
export type MintingSecret<T> =
  | { status: 'ok'; value: T }
  | { status: 'missing'; detail: string }
  | { status: 'unavailable'; detail: string };

/**
 * Reads one minting credential at most once per `MINTING_CREDENTIAL_CACHE_MS`, keeping the value
 * in memory only; concurrent reads share one in-flight read. A `missing` answer clears the cache,
 * and `invalidate()` drops it when the service the credential was used for refused it, so the
 * next read sees a rotation at once.
 */
export class MintingSecretCache<T> {
  #cached: { value: T; readAt: number } | null = null;
  #pending: Promise<MintingSecret<T>> | null = null;

  constructor(private readonly read: () => Promise<MintingSecret<T>>) {}

  async get(): Promise<MintingSecret<T>> {
    const cached = this.#cached;
    if (cached !== null && Date.now() - cached.readAt < MINTING_CREDENTIAL_CACHE_MS) {
      return { status: 'ok', value: cached.value };
    }
    this.#pending ??= this.#read().finally(() => {
      this.#pending = null;
    });
    return await this.#pending;
  }

  /** Drops the cached value: the next read goes to the manager. */
  invalidate(): void {
    this.#cached = null;
  }

  async #read(): Promise<MintingSecret<T>> {
    const read = await this.read();
    if (read.status === 'ok') this.#cached = { value: read.value, readAt: Date.now() };
    else if (read.status === 'missing') this.#cached = null;
    return read;
  }
}
