/** Decoded prompt values, their cache entries, and the size bound the cache measures. */
type ToolArguments = Record<string, unknown>;
interface ReasoningSeal {
  readonly id: string;
  readonly encrypted_content: string;
}
type CachedValue =
  | { readonly kind: 'arguments'; readonly value: ToolArguments }
  | { readonly kind: 'seal'; readonly value: ReasoningSeal };
interface CachedEntry {
  readonly scope: string;
  readonly key: string;
  readonly value: CachedValue;
  readonly bytes: number;
  readonly expiresAt: number;
  seen: number;
}
interface Lookup {
  readonly source: string;
  readonly seen: number;
  readonly kind: CachedValue['kind'];
}
interface StoredValue {
  readonly source: string;
  readonly seen: number;
  readonly value: CachedValue;
}
interface RenderRef {
  readonly scope: string;
  readonly seen: number;
}

const cloneJson = (value: unknown): unknown => {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => cloneJson(item));
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneJson(item)]));
};

const cloneArguments = (value: ToolArguments): ToolArguments =>
  Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneJson(item)]));

const cloneSeal = (value: ReasoningSeal): ReasoningSeal => ({ ...value });

const measureArray = (value: readonly unknown[]): number => {
  let bytes = 16;
  for (const item of value) {
    bytes += measure(item);
  }
  return bytes;
};

const measureObject = (value: object): number => {
  let bytes = 16;
  for (const key of Object.keys(value)) {
    bytes += key.length * 2 + measure(Reflect.get(value, key)) + 8;
  }
  return bytes;
};

const measure = (value: unknown): number => {
  if (typeof value === 'string') {
    return value.length * 2;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return 8;
  }
  if (typeof value !== 'object' || value === null) {
    return 4;
  }
  return Array.isArray(value) ? measureArray(value) : measureObject(value);
};

export type {
  CachedEntry,
  CachedValue,
  Lookup,
  ReasoningSeal,
  RenderRef,
  StoredValue,
  ToolArguments,
};
export { cloneArguments, cloneSeal, measure };
