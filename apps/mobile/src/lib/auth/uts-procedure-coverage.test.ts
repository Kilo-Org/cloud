import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  KILO_API_UTS_PROCEDURE_SCOPES,
  THIRD_PARTY_CLIENTS,
  UTS_SCOPE_REGISTRY,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';

import { mobileUtsRoutedProcedures } from './uts-procedures';

/**
 * The mobile UTS client routes only procedures in the shared procedure→scope table whose scope the
 * sign-in grant holds, and the table is what the Web receiver accepts. This suite fails when the
 * app grows a call path that the link does not route and that is not in the checked-in ratchet of
 * known gaps, so the two sides cannot drift.
 *
 * The app reaches the router through three fixed entries (`trpc` from `useTRPC()` and from
 * parameters typed from it, the `trpcClient` exported by `lib/trpc`, and `utils` from `useUtils()`)
 * plus any client a file builds with `createTRPCClient`, `createTRPCOptionsProxy` or a fixture
 * client; those bound names are discovered from their constructor line.
 *
 * `uts-procedure-gaps.json` lists the paths the app calls today that the link does not route.
 * Phase B removes entries as it routes them, and the last one deletes the file.
 */

const SOURCE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const COVERAGE_FILE = fileURLToPath(new URL('uts-procedure-coverage.test.ts', import.meta.url));
const RATCHET_FILE = fileURLToPath(new URL('uts-procedure-gaps.json', import.meta.url));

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

const ROUTED = mobileUtsRoutedProcedures();
const RATCHET: readonly string[] = JSON.parse(readFileSync(RATCHET_FILE, 'utf8')) as string[];

describe('mobile UTS procedure coverage', () => {
  it('routes no call path outside the shared table except the checked-in ratchet', () => {
    const uncovered = [...calledProcedurePaths()]
      .filter(path => !ROUTED.has(path) && !RATCHET.includes(path))
      .sort();
    expect(uncovered).toEqual([]);
  });

  it('keeps the ratchet to paths the mobile link does not route', () => {
    expect(RATCHET.filter(path => ROUTED.has(path))).toEqual([]);
  });

  it('keeps the ratchet sorted so a shrink is a reviewable diff', () => {
    expect([...RATCHET].sort()).toEqual([...RATCHET]);
  });

  it('routes only paths the shared table admits under a held scope', () => {
    expect([...ROUTED].filter(path => !Object.hasOwn(KILO_API_UTS_PROCEDURE_SCOPES, path))).toEqual(
      []
    );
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
