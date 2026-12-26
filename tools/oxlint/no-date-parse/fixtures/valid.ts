import { importedEpochMs } from './numeric-helpers';

const iso = '2026-01-01T00:00:00Z';
const parseTimestamp = (value: string) => new Date(value);
const timestampMs = (value: string) => new Date(value).getTime();
const epochMsToDate = (value: number) => new Date(value);
const other = { parse: (value: string) => value };

declare const numericEpoch: number;
declare const knownDate: Date;
declare const props: { updatedAtMs: number };
const locallyNumericTimestamp = Date.now();
const locallyDate = new Date(0);

export const validCalls = () => [
  parseTimestamp(iso),
  timestampMs(iso),
  JSON.parse('{}'),
  Date.now(),
  Date.UTC(2026, 0, 1),
  new Date(iso).getTime(),
  Date['now'](),
  other.parse(iso),
];

export const validNewDates = () => [
  new Date(),
  new Date(0),
  new Date(Date.now()),
  new Date(numericEpoch),
  new Date(knownDate),
  new Date(locallyDate),
  new Date(2026, 0, 1),
  new Date(props.updatedAtMs),
  new Date(locallyNumericTimestamp),
  new Date(parseTimestamp(iso)),
  new Date(timestampMs(iso)),
  new Date(epochMsToDate(123)),
  new Date(Number(iso)),
  new Date(Date.now() + 1000),
  new Date(parseTimestamp(iso).getTime()),
  new Date(iso),
  new Date('2026-01-01T00:00:00Z'),
  new Date(`${iso.slice(0, 10)}T00:00:00Z`),
];

export const destructuredTyped = ({ updatedAt }: { updatedAt: number }) => new Date(updatedAt);

export const conditionalSafe = (flag: boolean) => {
  const updatedAt = Date.now();
  return new Date(flag ? updatedAt : updatedAt);
};

export const logicalSafe = (flag: boolean) => {
  const updatedAt = Date.now();
  return new Date(updatedAt || updatedAt);
};

const { updatedAt: stableUpdatedAt } = { updatedAt: Date.now() };
export const fromObjectLiteral = () => new Date(stableUpdatedAt);

declare const deps: { now: () => number };
function numericHelper(): number {
  return Date.now();
}
function nullableNumericHelper(): number | null {
  return null;
}
export const fromNumericCalls = () => [
  new Date(deps.now()),
  new Date(numericHelper()),
  new Date(nullableNumericHelper() ?? 0),
];

const getEpochMs = () => Date.now();
function readNowMs() {
  return Date.now();
}
export const fromUnannotatedNumericHelpers = () => [new Date(getEpochMs()), new Date(readNowMs())];

export const fromImportedNumericHelper = () => new Date(importedEpochMs());
