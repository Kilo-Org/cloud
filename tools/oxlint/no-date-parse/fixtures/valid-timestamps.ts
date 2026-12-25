const parseTimestamp = (value: string) => new Date(value);
const timestampMs = (value: string) => parseTimestamp(value).getTime();
const timestampToIso = (value: string) => parseTimestamp(value).toISOString();

export function safeTimestampOperations(raw: string, json: string) {
  JSON.parse(json);
  const schema = { parse: (value: string) => value };
  schema.parse(raw);
  Date.now();
  Date.UTC(2026, 0, 1);
  parseTimestamp(raw);
  timestampMs(raw);
  timestampToIso(raw);
}

export function shadowedBlockDate(raw: string) {
  const Date = { parse: (value: string) => Number(value) };
  return Date.parse(raw);
}

export function shadowedParameter(Date: { parse: (value: string) => number }, raw: string) {
  return Date.parse(raw);
}

export function shadowedFunctionDate(raw: string) {
  function inner() {
    var Date = { parse: (value: string) => value };
    return Date.parse(raw);
  }
  return inner();
}

export function shadowedGlobalThis(raw: string) {
  const globalThis = { Date: { parse: (value: string) => value } };
  return globalThis.Date.parse(raw);
}
