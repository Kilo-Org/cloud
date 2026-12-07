/**
 * The part of a Worker `ExecutionContext` the client uses. A background revalidation is
 * passed to `waitUntil` so the runtime keeps the isolate alive until it settles.
 */
export type SecretsExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
};

export type SecretsSnapshot = {
  /** True when STS reported its copy stale, or when this client is past the fresh window. */
  stale: boolean;
  /** The time STS built the bundle, ISO-8601. */
  fetchedAt: string;
  etag: string;
};

/** One bundle version's metadata and the values it holds for the requested names. */
export type SecretsValues = {
  /** The bundle version every value and field of this read comes from. */
  etag: string;
  /** The time STS built the bundle, ISO-8601. */
  fetchedAt: string;
  /** True when STS reported its copy stale, or when this client is past the fresh window. */
  stale: boolean;
  /** The requested names the bundle holds a value for; a missing or ungranted name is absent. */
  values: Readonly<Partial<Record<string, string>>>;
  /**
   * The requested names this bundle version marks missing: the policy grants them and the manager
   * holds no value yet. A requested name in neither `values` nor `missing` is not granted.
   */
  missing: ReadonlySet<string>;
};

export type Secrets = {
  /** Resolves one secret value; throws `SecretUnavailableError` when the bundle cannot serve it. */
  get(name: string, ctx?: SecretsExecutionContext): Promise<string>;
  /**
   * Resolves several names from one bundle version, so metadata and values cannot come from two
   * different bundles. A name the bundle holds no value for is left out of `values`; `missing`
   * names the ones the bundle marks granted-but-unpublished.
   */
  getMany(names: Iterable<string>, ctx?: SecretsExecutionContext): Promise<SecretsValues>;
  /** Metadata for the bundle currently held in memory. */
  snapshot(ctx?: SecretsExecutionContext): Promise<SecretsSnapshot>;
};
