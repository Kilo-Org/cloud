import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  KILO_API_MOBILE_SESSION_DENY_PROCEDURES,
  THIRD_PARTY_CLIENTS,
  UTS_SCOPE_REGISTRY,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';

import { MOBILE_SESSION_SCOPE } from './uts-config';
import { mobileUtsProcedureScope } from './uts-procedures';

/**
 * The mobile UTS client routes every path the shared policy admits under the one mobile session
 * scope, and the Web receiver reads the same policy. This suite fails when the app grows a call
 * path outside the mobile router's namespaces or outside the checked-in deny-list, so the two
 * sides cannot drift.
 *
 * The app reaches the router through three fixed entries (`trpc` from `useTRPC()` and from
 * parameters typed from it, the `trpcClient` exported by `lib/trpc`, and `utils` from `useUtils()`)
 * plus any client a file builds with `createTRPCClient`, `createTRPCOptionsProxy` or a fixture
 * client; those bound names are discovered from their constructor line.
 */

const SOURCE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const COVERAGE_FILE = fileURLToPath(new URL('uts-procedure-coverage.test.ts', import.meta.url));

/** The fixed client entries: `useTRPC()`, the imperative client, and `useUtils()`. */
const CLIENT_ENTRIES = ['trpc', 'trpcClient', 'utils'] as const;
/** The constructors whose bound client a file may call through another name. */
const CLIENT_CONSTRUCTORS = [
  'useTRPC(',
  'useUtils(',
  'createTRPCClient',
  'createTRPCOptionsProxy',
  'createFixtureClient',
] as const;

const IDENTIFIER = '[A-Za-z_$][A-Za-z0-9_$]*';
const IDENTIFIER_END = /^[a-z][A-Za-z0-9]*$/;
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
const CLIENT_ACCESSORS: ReadonlySet<string> = new Set([
  'query',
  'mutate',
  'queryKey',
  'queryOptions',
  'mutationKey',
  'mutationOptions',
  'infiniteQueryKey',
  'infiniteQueryOptions',
  'useQuery',
  'useMutation',
  'useInfiniteQuery',
  'useSuspenseQuery',
  'useQueries',
  'usePrefetchQuery',
  'useUtils',
  'useQueryClient',
  'prefetch',
  'prefetchQuery',
  'pathFilter',
  'pathKey',
  'queryFilter',
  'setData',
  'getData',
  'setQueryData',
  'getQueryData',
  'invalidate',
  'refetch',
  'cancel',
  'ensureData',
  'reset',
  'then',
  'catch',
  'finally',
  'mutateAsync',
]);

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') {
        files.push(...sourceFiles(path));
      }
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

/** The identifiers a file calls the router through. */
function clientEntries(source: string): ReadonlySet<string> {
  const entries = new Set<string>(CLIENT_ENTRIES);
  for (const line of source.split('\n')) {
    if (CLIENT_CONSTRUCTORS.some(constructor => line.includes(constructor))) {
      const bound = /\b(?:const|let|var)\s+(?:\[\s*)?([A-Za-z_$][\w$]*)/.exec(line);
      const name = bound?.at(1);
      if (name !== undefined) {
        entries.add(name);
      }
    }
  }
  return entries;
}

/** The procedure path a call site names, or null when it is not a tRPC path. */
function procedurePath(raw: string): string | null {
  const segments = raw.split('.');
  if (segments.some(segment => !IDENTIFIER_END.test(segment))) {
    return null;
  }
  if (segments.some(segment => FILE_EXTENSIONS[segment] === true)) {
    return null;
  }
  let last = segments.at(-1);
  while (segments.length > 1 && last !== undefined && CLIENT_ACCESSORS.has(last)) {
    segments.pop();
    last = segments.at(-1);
  }
  return segments.length < 2 ? null : segments.join('.');
}

/** Every procedure path the app names, through any client entry, without client accessors. */
function calledProcedurePaths(): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const file of sourceFiles(SOURCE_ROOT)) {
    if (file !== COVERAGE_FILE) {
      const source = readFileSync(file, 'utf8');
      const entries = [...clientEntries(source)].map(entry =>
        entry.replaceAll('$', String.raw`\$`)
      );
      const callSite = new RegExp(
        `\\b(?:${entries.join('|')})\\.(${IDENTIFIER}(?:\\.${IDENTIFIER})+)`,
        'g'
      );
      for (const match of source.matchAll(callSite)) {
        const path = procedurePath(match[1] ?? '');
        if (path !== null) {
          paths.add(path);
        }
      }
    }
  }
  return paths;
}

const CALLED = calledProcedurePaths();

describe('mobile UTS procedure coverage', () => {
  it('routes every call path except the checked-in deny-list', () => {
    const uncovered = [...CALLED]
      .filter(
        path =>
          mobileUtsProcedureScope(path) === null &&
          !Object.hasOwn(KILO_API_MOBILE_SESSION_DENY_PROCEDURES, path)
      )
      .sort();
    expect(uncovered).toEqual([]);
  });

  it('never sends a deny-listed path', () => {
    expect(
      [...CALLED].filter(
        path =>
          Object.hasOwn(KILO_API_MOBILE_SESSION_DENY_PROCEDURES, path) &&
          mobileUtsProcedureScope(path) !== null
      )
    ).toEqual([]);
  });

  it('registers the one mobile session scope for the mobile client', () => {
    const entry = UTS_SCOPE_REGISTRY[MOBILE_SESSION_SCOPE];
    expect(entry).toBeDefined();
    expect(entry?.allowedClients).toContain('kilo-mobile');
    expect(entry?.allowedClients).not.toContain(THIRD_PARTY_CLIENTS);
    expect(entry?.patEligible).toBe(false);
    expect(entry?.requiresSession).toBe(true);
    expect(entry?.accountOnly).toBe(true);
    expect(entry?.delegable).toBe(false);
  });
});
