import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authorizeLegacyGitHubGraphql } from './github-legacy-graphql.js';
import {
  clearGitHubGraphqlDocumentCache,
  githubGraphqlParseCache,
  invalidateGitHubGraphqlDocument,
  parseGitHubGraphqlDocument,
} from './github-graphql-parse-cache.js';

const QUERY = `query Repository($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { id nameWithOwner }
}`;
const encode = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));

describe('GitHub GraphQL parse cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    clearGitHubGraphqlDocumentCache();
  });

  afterEach(() => {
    clearGitHubGraphqlDocumentCache();
    vi.useRealTimers();
  });

  it('parses documents without source locations', () => {
    const document = parseGitHubGraphqlDocument(QUERY);
    expect(document.kind).toBe('Document');
    expect(document.loc).toBeUndefined();
    expect(parseGitHubGraphqlDocument(QUERY)).toBe(document);
  });

  it('reuses cached documents and reparses after invalidation or clearing', () => {
    const first = parseGitHubGraphqlDocument(QUERY);
    expect(parseGitHubGraphqlDocument(QUERY)).toBe(first);

    invalidateGitHubGraphqlDocument(QUERY);
    const second = parseGitHubGraphqlDocument(QUERY);
    expect(second).not.toBe(first);
    expect(parseGitHubGraphqlDocument(QUERY)).toBe(second);

    clearGitHubGraphqlDocumentCache();
    const third = parseGitHubGraphqlDocument(QUERY);
    expect(third).not.toBe(second);
    expect(githubGraphqlParseCache.parse(QUERY)).toBe(third);
  });

  it('never caches invalid or over-limit queries', () => {
    expect(() => parseGitHubGraphqlDocument('query {')).toThrow();
    expect(githubGraphqlParseCache.size).toBe(0);

    const overLimit = `query { ${'field '.repeat(5000)} }`;
    expect(() => parseGitHubGraphqlDocument(overLimit)).toThrow();
    expect(githubGraphqlParseCache.size).toBe(0);

    const valid = parseGitHubGraphqlDocument(QUERY);
    expect(() => parseGitHubGraphqlDocument('query {')).toThrow();
    expect(githubGraphqlParseCache.size).toBe(1);
    expect(parseGitHubGraphqlDocument(QUERY)).toBe(valid);
  });

  it('evicts the least recently used entry at the maximum size', () => {
    const queries = Array.from({ length: 256 }, (_, index) => `query Q${index} { viewer { id } }`);
    const first = parseGitHubGraphqlDocument(queries[0]);
    const second = parseGitHubGraphqlDocument(queries[1]);
    for (const query of queries.slice(2)) parseGitHubGraphqlDocument(query);
    expect(githubGraphqlParseCache.size).toBe(256);

    // Refresh entry 0 so entry 1 becomes the least recently used.
    expect(parseGitHubGraphqlDocument(queries[0])).toBe(first);
    parseGitHubGraphqlDocument('query Overflow { viewer { login } }');
    expect(githubGraphqlParseCache.size).toBe(256);
    expect(parseGitHubGraphqlDocument(queries[0])).toBe(first);
    expect(parseGitHubGraphqlDocument(queries[1])).not.toBe(second);
  });

  it('expires entries after the insertion-based TTL', () => {
    const first = parseGitHubGraphqlDocument(QUERY);
    vi.advanceTimersByTime(5 * 60 * 1000 - 1);
    expect(parseGitHubGraphqlDocument(QUERY)).toBe(first);

    vi.advanceTimersByTime(1);
    const second = parseGitHubGraphqlDocument(QUERY);
    expect(second).not.toBe(first);
    expect(parseGitHubGraphqlDocument(QUERY)).toBe(second);
  });

  it('keeps authorization decisions identical for reused queries with different variables', () => {
    const run = (owner: string, name: string) =>
      authorizeLegacyGitHubGraphql(
        {
          contentType: 'application/json',
          body: encode({ query: QUERY, variables: { owner, name } }),
        },
        { owner: 'acme', repo: 'repo' }
      );

    expect(run('acme', 'repo')).toEqual(run('acme', 'repo'));
    expect(run('other', 'repo')).toEqual({ allowed: false, reason: 'repository_mismatch' });
  });
});
