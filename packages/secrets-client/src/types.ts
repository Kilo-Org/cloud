import type { SettingName, SettingRead } from '@kilocode/sts-contracts';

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

export type SecretsOptions = {
  /**
   * Ask STS for the workload's settings and revalidate every 90 seconds. Rollbacks must support
   * this protocol and retain active grants and their settings contract.
   */
  settings?: boolean;
  /** Also opts in. Set after grant audit and before activation; a missing pinned grant refuses. */
  requiredSettings?: readonly SettingName[];
};

export type Secrets = {
  /** Resolves one secret value; throws `SecretUnavailableError` when the bundle cannot serve it. */
  get(name: string, ctx?: SecretsExecutionContext): Promise<string>;
  /** Metadata for the bundle currently held in memory. */
  snapshot(ctx?: SecretsExecutionContext): Promise<SecretsSnapshot>;
  /**
   * One setting: `delivered` from the held bundle, `absent` when the bundle holds none, or
   * `unavailable` when no bundle is usable. Throws for a client created without `settings: true`.
   * Readers call `readSwitch`, never this directly.
   */
  setting<N extends SettingName>(name: N, ctx?: SecretsExecutionContext): Promise<SettingRead<N>>;
};
