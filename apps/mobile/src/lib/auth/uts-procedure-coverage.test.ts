import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  KILO_API_MOBILE_SESSION_EXCLUDED_PROCEDURES,
  THIRD_PARTY_CLIENTS,
  UTS_SCOPE_REGISTRY,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';

import { MOBILE_SESSION_SCOPE } from './uts-config';
import { mobileUtsProcedureScope } from './uts-procedures';

/**
 * The mobile UTS client routes every path the shared policy admits under the one mobile session
 * scope, and the Web receiver reads the same policy. This suite fails when the app grows a call
 * path that is neither in the checked-in allow-list nor in the documented exclusion list, so the
 * two sides cannot drift.
 *
 * The app reaches the router through three fixed entries (`trpc` from `useTRPC()` and from
 * parameters typed from it, the `trpcClient` exported by `lib/trpc`, and `utils` from `useUtils()`)
 * plus any client a file builds with `createTRPCClient`, `createTRPCOptionsProxy` or a fixture
 * client; those bound names are discovered from their constructor line. A binding such as
 * `const user = trpcClient.user` or `const { get } = trpc.user` becomes an alias for the prefixed
 * path, and an assignment from a client handle the scanner cannot resolve fails the suite.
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

/** `const|let|var <name or {a, b}> = <expression>` on one line. */
const ASSIGNMENT =
  /\b(?:const|let|var)\s+(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*([^\n;]*)/g;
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

type ClientEntries = {
  /** Every name the file calls the router through, with every path prefix it was bound to. */
  readonly prefix: ReadonlyMap<string, ReadonlySet<string>>;
  /** Assignments from a client handle the scanner cannot turn into a path prefix. */
  readonly unresolved: readonly string[];
};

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

/** The identifiers a file calls the router through, with every alias prefix each was bound to. */
function clientEntries(source: string): ClientEntries {
  const prefix = new Map<string, Set<string>>();
  const bind = (name: string, value: string): boolean => {
    const values = prefix.get(name) ?? new Set<string>();
    const before = values.size;
    values.add(value);
    prefix.set(name, values);
    return values.size !== before;
  };
  for (const entry of CLIENT_ENTRIES) {
    bind(entry, '');
  }
  for (const line of source.split('\n')) {
    if (CLIENT_CONSTRUCTORS.some(constructor => line.includes(constructor))) {
      const bound = /\b(?:const|let|var)\s+(?:\[\s*)?([A-Za-z_$][\w$]*)/.exec(line);
      const name = bound?.at(1);
      if (name !== undefined) {
        bind(name, '');
      }
    }
  }
  const unresolved: string[] = [];
  const applyAlias = (match: RegExpMatchArray): boolean => {
    const binding = (match[1] ?? '').trim();
    const rhs = (match[2] ?? '').replace(/^await\s+/, '').trim();
    const root = /^([A-Za-z_$][\w$]*)/.exec(rhs)?.at(1);
    const bases = root === undefined ? undefined : prefix.get(root);
    if (root === undefined || bases === undefined || binding === '') {
      return false;
    }
    const rest = rhs.slice(root.length);
    const segments = /^((?:\.[A-Za-z_$][\w$]*)*)\s*([\s\S]*)$/.exec(rest);
    const tail = segments === null ? rest : (segments.at(2) ?? '').trim();
    // A call result is a value, not another namespace; its own path is scanned directly.
    if (tail.startsWith('(')) {
      return false;
    }
    if (segments === null || (tail !== '' && tail !== 'as const' && tail !== '!')) {
      unresolved.push(`${binding} = ${rhs}`);
      return false;
    }
    const chain = (segments.at(1) ?? '').replace(/^\./, '');
    const prefixed = (base: string): string => {
      if (base === '' || chain === '') {
        return base === '' ? chain : base;
      }
      return `${base}.${chain}`;
    };
    let grew = false;
    if (binding.startsWith('{')) {
      for (const part of binding.slice(1, -1).split(',')) {
        const fields = part.split(':').map(field => field.trim());
        const key = fields.at(0);
        if (key !== undefined && key !== '') {
          for (const base of bases) {
            const full = prefixed(base);
            grew = bind(fields.at(1) ?? key, full === '' ? key : `${full}.${key}`) || grew;
          }
        }
      }
    } else {
      for (const base of bases) {
        grew = bind(binding, prefixed(base)) || grew;
      }
    }
    return grew;
  };
  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false;
    for (const match of source.matchAll(ASSIGNMENT)) {
      if (applyAlias(match)) {
        changed = true;
      }
    }
    if (!changed) {
      break;
    }
  }
  return { prefix, unresolved };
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

/** Add every procedure path one file names, once per alias prefix it was bound to. */
function addCalledPaths(source: string, paths: Set<string>): void {
  const { prefix } = clientEntries(source);
  const names = [...prefix.keys()].map(name => name.replaceAll('$', String.raw`\$`));
  const callSite = new RegExp(
    `\\b(${names.join('|')})\\.(${IDENTIFIER}(?:\\.${IDENTIFIER})+)`,
    'g'
  );
  for (const match of source.matchAll(callSite)) {
    const chain = match[2] ?? '';
    for (const base of prefix.get(match[1] ?? '') ?? new Set<string>()) {
      const path = procedurePath(base === '' ? chain : `${base}.${chain}`);
      if (path !== null) {
        paths.add(path);
      }
    }
  }
}

/** Every procedure path the app names through any client or alias, without client accessors. */
function calledProcedurePaths(): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const file of sourceFiles(SOURCE_ROOT)) {
    if (file !== COVERAGE_FILE) {
      addCalledPaths(readFileSync(file, 'utf8'), paths);
    }
  }
  return paths;
}

/** Every assignment from a client handle that the scanner could not resolve to a prefix. */
function unresolvedAssignments(): string[] {
  const unresolved: string[] = [];
  for (const file of sourceFiles(SOURCE_ROOT)) {
    if (file !== COVERAGE_FILE) {
      for (const line of clientEntries(readFileSync(file, 'utf8')).unresolved) {
        unresolved.push(`${file.slice(SOURCE_ROOT.length + 1)}: ${line}`);
      }
    }
  }
  return unresolved;
}

/** Router and cache objects the scanner sees as paths; they name no procedure. */
const NON_PROCEDURE_PATHS: ReadonlySet<string> = new Set([
  'organizations.groups',
  'organizations.modes',
  'organizations.securityAgent',
]);

const CALLED = calledProcedurePaths();

describe('mobile UTS procedure coverage', () => {
  it('routes every call path except the documented exclusion list', () => {
    const uncovered = [...CALLED]
      .filter(
        path =>
          !NON_PROCEDURE_PATHS.has(path) &&
          mobileUtsProcedureScope(path) === null &&
          !Object.hasOwn(KILO_API_MOBILE_SESSION_EXCLUDED_PROCEDURES, path)
      )
      .sort();
    expect(uncovered).toEqual([]);
  });

  it('resolves every assignment made from a client handle', () => {
    expect(unresolvedAssignments()).toEqual([]);
  });

  it('resolves a namespace alias to its procedure path', () => {
    expect(CALLED.has('user.revokeCurrentDeviceSession')).toBe(true);
    expect(mobileUtsProcedureScope('user.revokeCurrentDeviceSession')).toBe(MOBILE_SESSION_SCOPE);
  });

  it('never sends an excluded path', () => {
    expect(
      [...CALLED].filter(
        path =>
          Object.hasOwn(KILO_API_MOBILE_SESSION_EXCLUDED_PROCEDURES, path) &&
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
