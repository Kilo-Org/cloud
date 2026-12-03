import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  KILO_API_UTS_PROCEDURE_SCOPES,
  THIRD_PARTY_CLIENTS,
  UTS_SCOPE_REGISTRY,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';

/**
 * The mobile UTS client routes only procedures in the shared procedure→scope table, and the table
 * is what the Web receiver accepts. This suite fails when the app grows a call path that is not in
 * the table and not in the checked-in ratchet of known gaps, so the two sides cannot drift.
 *
 * `uts-procedure-gaps.json` lists the paths the app calls today that the table does not admit.
 * Phase B removes entries as it routes them, and the last one deletes the file.
 */

const SOURCE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const COVERAGE_FILE = fileURLToPath(new URL('./uts-procedure-coverage.test.ts', import.meta.url));
const RATCHET_FILE = fileURLToPath(new URL('./uts-procedure-gaps.json', import.meta.url));

/** `trpc.<ns>.<proc>` and `utils.<ns>.<proc>`, namespaces included. */
const CALL_SITE = /\b(?:trpc|utils)\.([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+)/g;
const IDENTIFIER = /^[a-z][A-Za-z0-9]*$/;
/** A module path such as `./utils.test.ts`, never a tRPC path. */
const FILE_EXTENSIONS: Readonly<Record<string, true>> = {
  ts: true,
  tsx: true,
  js: true,
  jsx: true,
  json: true,
  mjs: true,
  cjs: true,
  md: true,
  snap: true,
};
/** The client accessors that follow a procedure path, such as `.query()` or `.pathKey()`. */
const CLIENT_ACCESSORS: Readonly<Record<string, true>> = {
  query: true,
  mutate: true,
  queryKey: true,
  queryOptions: true,
  mutationKey: true,
  mutationOptions: true,
  infiniteQueryKey: true,
  infiniteQueryOptions: true,
  useQuery: true,
  useMutation: true,
  useInfiniteQuery: true,
  useSuspenseQuery: true,
  useQueries: true,
  usePrefetchQuery: true,
  useUtils: true,
  useQueryClient: true,
  prefetch: true,
  prefetchQuery: true,
  pathFilter: true,
  pathKey: true,
  queryFilter: true,
  setData: true,
  getData: true,
  setQueryData: true,
  getQueryData: true,
  invalidate: true,
  refetch: true,
  cancel: true,
  ensureData: true,
  reset: true,
  then: true,
  catch: true,
  finally: true,
  mutateAsync: true,
};

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') files.push(...sourceFiles(path));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

/** The procedure path a call site names, or null when it is not a tRPC path. */
function procedurePath(raw: string): string | null {
  const segments = raw.split('.');
  if (segments.some(segment => !IDENTIFIER.test(segment))) {
    return null;
  }
  if (segments.some(segment => FILE_EXTENSIONS[segment] === true)) {
    return null;
  }
  let last = segments.at(-1);
  while (segments.length > 1 && last !== undefined && CLIENT_ACCESSORS[last] === true) {
    segments.pop();
    last = segments.at(-1);
  }
  return segments.length < 2 ? null : segments.join('.');
}

/** Every tRPC procedure path the app names in a call, with its client accessors trimmed. */
function calledProcedurePaths(): string[] {
  const paths = new Set<string>();
  for (const file of sourceFiles(SOURCE_ROOT)) {
    if (file !== COVERAGE_FILE) {
      for (const match of readFileSync(file, 'utf8').matchAll(CALL_SITE)) {
        const path = procedurePath(match[1]);
        if (path !== null) {
          paths.add(path);
        }
      }
    }
  }
  return [...paths].sort();
}

const RATCHET: readonly string[] = JSON.parse(readFileSync(RATCHET_FILE, 'utf8')) as string[];

describe('mobile UTS procedure coverage', () => {
  it('routes no call path outside the shared table except the checked-in ratchet', () => {
    const uncovered = calledProcedurePaths().filter(
      path => !Object.hasOwn(KILO_API_UTS_PROCEDURE_SCOPES, path) && !RATCHET.includes(path)
    );
    expect(uncovered).toEqual([]);
  });

  it('keeps the ratchet to paths the shared table does not admit', () => {
    expect(RATCHET.filter(path => Object.hasOwn(KILO_API_UTS_PROCEDURE_SCOPES, path))).toEqual([]);
  });

  it('keeps the ratchet sorted so a shrink is a reviewable diff', () => {
    expect([...RATCHET].sort()).toEqual([...RATCHET]);
  });

  it('registers every procedure scope for a first-party client', () => {
    const scopes = new Set(Object.values(KILO_API_UTS_PROCEDURE_SCOPES));
    expect([...scopes].filter(scope => !Object.hasOwn(UTS_SCOPE_REGISTRY, scope))).toEqual([]);
    expect(
      [...scopes].filter(scope => {
        const clients = UTS_SCOPE_REGISTRY[scope]?.allowedClients ?? [];
        return !clients.some(client => client !== THIRD_PARTY_CLIENTS);
      })
    ).toEqual([]);
  });
});
