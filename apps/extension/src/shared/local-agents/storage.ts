/* eslint-disable typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type over interface */
export type MaybePromise<Value> = Promise<Value> | Value;

/** WXT keys carry their area as a prefix; these modules only use `local:` and `session:`. */
export type LocalAgentStorageKey = `local:${string}` | `session:${string}`;

/** The WXT storage surface these modules use; both areas go through one object. */
export type LocalAgentStorageArea = {
  getItem(key: LocalAgentStorageKey): MaybePromise<unknown>;
  setItem(key: LocalAgentStorageKey, value: unknown): MaybePromise<void>;
  removeItem(key: LocalAgentStorageKey): MaybePromise<void>;
};

export type LocalAgentStorageWatch = (
  key: LocalAgentStorageKey,
  callback: () => void
) => () => void;
