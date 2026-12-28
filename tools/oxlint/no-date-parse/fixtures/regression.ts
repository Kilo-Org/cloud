import { GLANCEABLE_STALE_MS } from './constants';

const iso = '2026-01-01T00:00:00Z';
const parseTimestamp = (value: string) => new Date(value.replace(' ', 'T'));
const session = { updatedAt: iso };

export const computedStaleAt = () => {
  const staleAt = parseTimestamp(session.updatedAt).getTime() + GLANCEABLE_STALE_MS;
  return new Date(staleAt);
};

export const normalizedIsoDate = (value: string) => new Date(value.slice(0, 10) + 'T00:00:00Z');

export const normalizedReplaceConcat = (value: string) => {
  const normalized = value.replace(' ', 'T') + '';
  return new Date(normalized);
};
