import { GLANCEABLE_STALE_MS } from './constants';

const iso = '2026-01-01T00:00:00Z';
const parseTimestamp = (value: string) => new Date(value.replace(' ', 'T'));
const timestampMs = (value: string) => parseTimestamp(value).getTime();
const other = { parse: (value: string) => value };
const entry = { dataUpdatedAt: 1_750_000_000_000 };
const getOffset = () => 0;
const queryError = { errorUpdatedAt: 1_750_000_000_000 };
const numericNow = Date.now();
const numericSum = numericNow + 1_000;

export const validCalls = () => [
  parseTimestamp(iso),
  timestampMs(iso),
  JSON.parse('{}'),
  Date.now(),
  Date.UTC(2026, 0, 1),
  Date['now'](),
  other.parse(iso),
  new Date(),
  new Date(0),
  new Date(numericNow),
  new Date(numericNow + 1_000),
  new Date(Date.now()),
  new Date(2026, 0, 1),
  new Date(new Date(0)),
  new Date(parseTimestamp(iso).getTime()),
  new Date(timestampMs(iso) ?? 0),
  new Date(entry.dataUpdatedAt),
  new Date(queryError.errorUpdatedAt),
  new Date(numericSum),
  new Date(iso && Date.now()),
  new Date(iso.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')),
  new Date(`${iso.slice(0, 10)}T00:00:00Z`),
];

export const numericTimestampName = () => {
  const updatedAt = numericNow + 1_000;
  return new Date(updatedAt);
};
export const numericLogicalResult = () => {
  const updatedAt = iso && Date.now();
  return new Date(updatedAt);
};
export const repeatedTimestamp = () => {
  const checkedAt = Date.now();
  return new Date(checkedAt || checkedAt);
};
export const branchNumeric = (flag: boolean) => {
  const checkedAt = Date.now();
  const updatedAt = flag ? checkedAt + 0 : checkedAt;
  return new Date(updatedAt);
};
export const branchRevisit = (flag: boolean) => {
  const checkedAt = Date.now();
  return new Date(flag ? checkedAt : checkedAt);
};

export const normalizeLocal = (value: string) => {
  const normalized = value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  return new Date(normalized);
};

export const normalizeDateOnly = (value: string) => {
  const date = new Date(0);
  date.setFullYear(
    Number(value.slice(0, 4)),
    Number(value.slice(5, 7)) - 1,
    Number(value.slice(8, 10))
  );
  return date;
};

export const numericTimestamp = (checkedAt: number) => new Date(checkedAt);
export const annotatedNumericExpression = () => {
  const staleAt: number = Date.now() + getOffset();
  return new Date(staleAt);
};
export const localNumeric = () => {
  const staleAt = Date.now() + 1_000;
  return new Date(staleAt);
};
export const dateObject = (date: Date) => new Date(date);

export const computedStaleAt = () => {
  const staleAt = parseTimestamp(iso).getTime() + GLANCEABLE_STALE_MS;
  return new Date(staleAt);
};
export const normalizedIsoDate = (value: string) => new Date(value.slice(0, 10) + 'T00:00:00Z');
export const normalizedReplaceConcat = (value: string) => {
  const normalized = value.replace(' ', 'T') + '';
  return new Date(normalized);
};
