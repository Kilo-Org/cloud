declare function parseTimestamp(value: string | null | undefined): Date;

declare const capturedAt: string;
declare const dataUpdatedAt: number;
declare const errorUpdatedAt: number;
declare const checkedAtMs: number;
declare const staleAt: number;
declare const confirmedAt: number;
declare const someDate: Date;
declare const now: number;
declare const seconds: number;
declare const row: { created: number; retires_on: string };

export const validConstructs = () => [
  parseTimestamp(capturedAt),
  new Date(),
  new Date(2026, 0, 1),
  new Date(dataUpdatedAt),
  new Date(errorUpdatedAt),
  new Date(checkedAtMs),
  new Date(staleAt),
  new Date(confirmedAt),
  new Date(someDate),
  new Date(now),
  new Date(seconds * 1000),
  new Date(row.created * 1000),
  new Date(row.created + 500),
  new Date(`${row.retires_on}T00:00:00Z`),
  new Date('2026-01-01T00:00:00Z'),
  new Date(Date.now()),
];
