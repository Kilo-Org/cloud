export function readAndDelete(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  record.foo = value;
  record['bar'] = value;
  record[`baz`] = value;
  const read = record[key];
  delete record[key];
  return { read, has: key in record };
}

export function nonPlainTargets(key: string, value: unknown) {
  const map = new Map<string, unknown>();
  map[key] = value;

  const list: Record<string, unknown>[] = [];
  list[key] = value;

  class Counter {
    readonly values: Record<string, unknown> = {};
  }
  const counter = new Counter();
  counter.values[key] = value;
}

export function nullPrototypeTargets(key: string, value: unknown) {
  const created = Object.create(null) as Record<string, unknown>;
  created[key] = value;

  const literal = { __proto__: null } as unknown as Record<string, unknown>;
  literal[key] = value;
}

export function nonProvableTarget(record: Record<string, unknown>, key: string, value: unknown) {
  record[key] = value;
  const existing = Math.random() > 0.5 ? record : {};
  existing[key] = value;
}

export function guardByInequality(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (key !== '__proto__') {
    record[key] = value;
  }
  return record;
}

export function guardByReversedEquality(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if ('__proto__' === key) {
    return record;
  }
  record[key] = value;
  return record;
}

export function guardByElseBranch(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (key === '__proto__') {
    Object.defineProperty(record, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else {
    record[key] = value;
  }
  return record;
}

export function guardByContinue(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  for (const entry of [key]) {
    if (entry === '__proto__') continue;
    record[entry] = value;
  }
  return record;
}

declare function isSafeKey(key: string): boolean;

export function guardByKnownPredicate(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (isSafeKey(key)) {
    record[key] = value;
  }
  return record;
}

export function guardByNegatedKnownPredicate(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (!isSafeKey(key)) {
    return record;
  }
  record[key] = value;
  return record;
}

export function guardInsideLogical(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  key !== '__proto__' && (record[key] = value);
  return record;
}

export function definePropertyWrites(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  Reflect.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return record;
}

export function guardDestructuringTargets(key: string, values: unknown[]) {
  const record: Record<string, unknown> = {};
  if (key !== '__proto__') {
    [record[key]] = values;
    for (record[key] of values) void record;
  }
  return record;
}

export function guardStableKeyAfterEarlyExit(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (key === '__proto__') return record;
  record[key] = value;
  return record;
}

export function guardReassignedInsideLoopAfterWrite(key: string, next: string, items: unknown[]) {
  const record: Record<string, unknown> = {};
  for (const item of items) {
    if (key !== '__proto__') {
      record[key] = item;
      key = next;
    }
  }
  return record;
}

export function copyObjectKeysSafe(source: Record<string, unknown>, value: unknown) {
  const defined: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    Object.defineProperty(defined, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const nullProto = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    nullProto[key] = value;
  }
  return { defined, nullProto };
}

export function copyObjectEntriesSafe(source: Record<string, unknown>) {
  const defined: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    Object.defineProperty(defined, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const nullProto = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(source)) {
    nullProto[key] = value;
  }
  return { defined, nullProto };
}
