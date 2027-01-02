export function assignDynamic(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  record[key] = value; // reported
}

export function assignCompound(key: string, amount: number) {
  const record: Record<string, number> = {};
  record[key] += amount; // reported
}

export function updateDynamic(key: string) {
  const record: Record<string, number> = {};
  record[key]++; // reported
  ++record[key]; // reported
}

export function assignLiteralProto(value: unknown) {
  const record: Record<string, unknown> = {};
  record['__proto__'] = value; // reported
  record[`__proto__`] = value; // reported
}

export function assignInsideProtoBranch(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (key === '__proto__') {
    record[key] = value; // reported
  }
  return record;
}

export function assignAfterWrongEarlyReturn(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (key !== '__proto__') return record;
  record[key] = value; // reported
  return record;
}

declare function isOtherKey(key: string): boolean;

export function assignUnderUnrelatedPredicate(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (isOtherKey(key)) {
    record[key] = value; // reported
  }
  return record;
}

export function assignCastRecord(key: string, value: unknown) {
  const record = {} as Record<string, unknown>;
  record[key] = value; // reported
}

export function assignInlineLiteral(key: string, value: unknown) {
  ({} as Record<string, unknown>)[key] = value; // reported
}

export function assignAfterGuardReassignment(key: string, next: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (key !== '__proto__') {
    key = next;
    record[key] = value; // reported
  }
  return record;
}

export function assignAfterEarlyExitReassignment(key: string, next: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (key === '__proto__') return record;
  key = next;
  record[key] = value; // reported
  return record;
}

export function assignThroughShadowedKey(key: string, next: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (key !== '__proto__') {
    {
      const key = next;
      record[key] = value; // reported
    }
  }
  return record;
}

export function assignWithCallExpressionKey(getKey: () => string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (getKey() !== '__proto__') {
    record[getKey()] = value; // reported
  }
  return record;
}

function isSafeKey(key: string) {
  return key.length > 0;
}

export function assignUnderLocalPredicate(key: string, value: unknown) {
  const record: Record<string, unknown> = {};
  if (isSafeKey(key)) {
    record[key] = value; // reported
  }
  return record;
}

export function assignDestructuringArrayTarget(key: string, values: unknown[]) {
  const record: Record<string, unknown> = {};
  [record[key]] = values; // reported
  return record;
}

export function assignDestructuringObjectTarget(key: string, source: { value: unknown }) {
  const record: Record<string, unknown> = {};
  ({ value: record[key] } = source); // reported
  return record;
}

export function assignForInTarget(key: string, items: Record<string, string>) {
  const record: Record<string, unknown> = {};
  for (record[key] in items) void record; // reported
  return record;
}

export function assignForOfTarget(key: string, items: unknown[]) {
  const record: Record<string, unknown> = {};
  for (record[key] of items) void record; // reported
  return record;
}

export function assignInLoopAfterGuardReassignment(key: string, next: string, items: unknown[]) {
  const record: Record<string, unknown> = {};
  if (key !== '__proto__') {
    for (const item of items) {
      record[key] = item; // reported
      key = next;
    }
  }
  return record;
}

export function assignForOfTargetAfterGuardReassignment(
  key: string,
  next: string,
  items: unknown[]
) {
  const record: Record<string, unknown> = {};
  if (key !== '__proto__') {
    for (record[key] of items) key = next; // reported
  }
  return record;
}

export function assignObjectKeysCopy(source: Record<string, unknown>, value: unknown) {
  const record: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    record[key] = value; // reported
  }
  return record;
}

export function assignObjectEntriesCopy(source: Record<string, unknown>) {
  const record: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    record[key] = value; // reported
  }
  return record;
}
