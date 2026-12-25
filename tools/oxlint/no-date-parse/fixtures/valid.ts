const iso = '2026-01-01T00:00:00Z';
const parseTimestamp = (value: string) => new Date(value);
const timestampMs = (value: string) => new Date(value).getTime();
const other = { parse: (value: string) => value };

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
