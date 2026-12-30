import { describe, expect, it } from 'vitest';
import { MODEL_EVAL_INGEST_SYNC_PATH } from './model-eval-ingest';

describe('model eval ingest contracts', () => {
  it('pins the internal sync route path', () => {
    expect(MODEL_EVAL_INGEST_SYNC_PATH).toBe('/internal/sync');
  });
});
