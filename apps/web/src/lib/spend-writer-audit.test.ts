import { resolve } from 'node:path';

import {
  CLASSIFIED_INCREMENT_WRITERS,
  detectIncrementWriters,
} from '../../../../scripts/spend-writer-audit.mjs';

const REPOSITORY_ROOT = resolve(process.cwd(), '../..');

describe('Credit-spend writer audit', () => {
  test('requires every direct microdollars_used increment to have an explicit classification', () => {
    const detectedWriters = detectIncrementWriters(REPOSITORY_ROOT);

    expect(detectedWriters).toEqual(Object.keys(CLASSIFIED_INCREMENT_WRITERS).sort());
  });
});
