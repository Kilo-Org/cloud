import { INGEST_CHUNK_MAX_BYTES } from '../util/ingest-limits';

export type DirectIngestConfigInput = {
  DIRECT_INGEST_MAX_BYTES: string | undefined;
};

export type DirectIngestConfig = {
  maxBytes: number;
};

export type DirectIngestConfigErrorReason = 'invalid_max_bytes';

export type DirectIngestConfigResult =
  | { ok: true; config: DirectIngestConfig }
  | { ok: false; reason: DirectIngestConfigErrorReason };

const unsignedIntegerPattern = /^(0|[1-9]\d*)$/;

export function parseDirectIngestConfig(input: DirectIngestConfigInput): DirectIngestConfigResult {
  const maxBytes = parseUnsignedInteger(input.DIRECT_INGEST_MAX_BYTES);
  if (maxBytes === null || maxBytes === 0 || maxBytes > INGEST_CHUNK_MAX_BYTES) {
    return { ok: false, reason: 'invalid_max_bytes' };
  }

  return { ok: true, config: { maxBytes } };
}

function parseUnsignedInteger(value: string | undefined): number | null {
  if (value === undefined || !unsignedIntegerPattern.test(value)) {
    return null;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
