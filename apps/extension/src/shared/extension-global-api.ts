/**
 * The WebExtension runtime globals. Chrome exposes only `chrome`; Firefox exposes both
 * `browser` (Promise-based) and `chrome`, and some environments or polyfills expose only one.
 */
export interface ExtensionGlobalScope<TApis extends object> {
  readonly browser?: TApis | undefined;
  readonly chrome?: TApis | undefined;
}

/**
 * Resolves one extension API namespace from the runtime globals, preferring `browser`
 * over `chrome`. Resolution is per namespace so every API in a mixed environment binds
 * consistently, while an absent key still falls back to the other global.
 */
export const resolveExtensionApi = <TApis extends object, TKey extends keyof TApis>(
  scope: ExtensionGlobalScope<TApis>,
  key: TKey
): TApis[TKey] | undefined => scope.browser?.[key] ?? scope.chrome?.[key];
