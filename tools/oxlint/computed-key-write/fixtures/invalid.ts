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
