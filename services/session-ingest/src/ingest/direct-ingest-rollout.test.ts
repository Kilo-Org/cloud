import { describe, expect, it } from 'vitest';

import { parseDirectIngestConfig } from './direct-ingest-rollout';

function validInput() {
  return {
    DIRECT_INGEST_MAX_BYTES: '4194304',
  };
}

describe('parseDirectIngestConfig', () => {
  it.each([undefined, '', ' ', '0', '-1', '1.5', '01', '4194305', 'Infinity', '9007199254740992'])(
    'fails closed for invalid max bytes %j',
    maxBytes => {
      expect(
        parseDirectIngestConfig({ ...validInput(), DIRECT_INGEST_MAX_BYTES: maxBytes })
      ).toEqual({ ok: false, reason: 'invalid_max_bytes' });
    }
  );

  it('accepts the supported direct body cap', () => {
    expect(
      parseDirectIngestConfig({
        ...validInput(),
        DIRECT_INGEST_MAX_BYTES: '4194304',
      })
    ).toEqual({ ok: true, config: { maxBytes: 4194304 } });
  });
});
