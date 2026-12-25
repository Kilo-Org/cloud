import { describe, expect, it } from 'vitest';

import { FILES_MAX_LISTED, FILES_MAX_PAGES, FILES_PAGE_SIZE } from './file-limits';

describe('PR review file limits', () => {
  it('pairs the server page size and page ceiling with GitHub 3,000-file boundary', () => {
    expect(FILES_PAGE_SIZE).toBe(50);
    expect(FILES_MAX_PAGES).toBe(60);
    expect(FILES_MAX_LISTED).toBe(FILES_PAGE_SIZE * FILES_MAX_PAGES);
    expect(FILES_MAX_LISTED).toBe(3000);
  });
});
