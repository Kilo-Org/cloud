import {
  PAGE_SIZE,
  createGitUrlMatcher,
  sessionListLimitSchema,
  sessionSearchLimitSchema,
  type gitUrlFilterField,
} from './session-filters';
import type * as SessionIngestContracts from '@kilocode/session-ingest-contracts';
import { normalizeGitUrl } from '@/lib/integrations/platforms/github/normalize-git-url';

jest.mock('@/lib/integrations/platforms/github/normalize-git-url', () => ({
  normalizeGitUrl: jest.fn((url: string) =>
    url === 'git@github.com:Kilo/Repo.git' ? 'https://github.com/kilo/repo' : url
  ),
}));

const normalizeMock = jest.mocked(normalizeGitUrl);

describe('session limit schemas', () => {
  it.each([
    ['list', sessionListLimitSchema],
    ['search', sessionSearchLimitSchema],
  ] as const)('rejects fractional %s limits', (_name, schema) => {
    expect(schema.safeParse(1.5).success).toBe(false);
    expect(schema.safeParse(10)).toEqual({ success: true, data: 10 });
    expect(schema.parse(undefined)).toBe(PAGE_SIZE);
  });
});

describe('gitUrlFilterField', () => {
  it('derives its bound from the shared MAX_GIT_URL_LENGTH', async () => {
    let isolated!: { gitUrlFilterField: typeof gitUrlFilterField };
    await jest.isolateModulesAsync(async () => {
      try {
        jest.doMock('@kilocode/session-ingest-contracts', () => ({
          ...jest.requireActual<typeof SessionIngestContracts>(
            '@kilocode/session-ingest-contracts'
          ),
          MAX_GIT_URL_LENGTH: 12,
        }));
        isolated = await import('./session-filters');
      } finally {
        jest.dontMock('@kilocode/session-ingest-contracts');
      }
    });

    expect(isolated.gitUrlFilterField.safeParse('a'.repeat(12)).success).toBe(true);
    expect(isolated.gitUrlFilterField.safeParse('a'.repeat(13)).success).toBe(false);
  });
});

describe('createGitUrlMatcher', () => {
  beforeEach(() => {
    normalizeMock.mockClear();
  });

  it('normalizes the filter once and matches normalized and legacy URLs', () => {
    const matcher = createGitUrlMatcher(['git@github.com:Kilo/Repo.git', 'https://a.test/other']);
    expect(normalizeMock).toHaveBeenCalledTimes(2);

    for (let index = 0; index < 1000; index += 1) {
      expect(matcher('https://github.com/kilo/repo')).toBe(true);
      expect(matcher('git@github.com:Kilo/Repo.git')).toBe(true);
      expect(matcher('https://a.test/other')).toBe(true);
      expect(matcher('https://a.test/missing')).toBe(false);
    }
    expect(normalizeMock).toHaveBeenCalledTimes(2);
  });

  it('rejects rows without a URL only when a filter is present', () => {
    expect(createGitUrlMatcher(undefined)(null)).toBe(true);
    expect(createGitUrlMatcher(undefined)('https://a.test/repo')).toBe(true);
    expect(createGitUrlMatcher('https://a.test/repo')(null)).toBe(false);
  });
});
