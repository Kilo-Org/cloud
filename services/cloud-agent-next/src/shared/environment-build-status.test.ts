import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import {
  parseSync,
  Visitor,
  type ExportAllDeclaration,
  type ExportNamedDeclaration,
  type ImportDeclaration,
  type ImportExpression,
} from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import * as sdk from '../../../../packages/cloud-agent-sdk/src/environment-build-status';
import * as canonical from '../../../../packages/sandbox-sdk/src/environment-build-status';
import * as protocol from './environment-build-protocol.js';
import * as shared from './environment-build-status.js';
import { environmentBuildRequestResultSchema } from './environment-build-status.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const WEB_ROOT = join(REPO_ROOT, 'apps/web');
const SHARED_ROOT = join(REPO_ROOT, 'services/cloud-agent-next/src/shared');
const SANDBOX_SDK_STATUS = join(REPO_ROOT, 'packages/sandbox-sdk/src/environment-build-status.ts');
// Next's resolver tries these extensions only when the request carries no module extension. An
// explicit `.js` request for a `.ts` source is not rewritten, so it must fail unless that exact
// file exists.
const MODULE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json'] as const;
const EXPLICIT_MODULE_EXTENSIONS = new Set<string>(MODULE_EXTENSIONS);
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

interface PathMapping {
  pattern: string;
  targets: string[];
}

const accepted = {
  status: 'accepted' as const,
  buildId: '00000000-0000-4000-8000-0000000000b1',
  created: true,
};

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function resolveModule(candidate: string): string | null {
  if (isFile(candidate)) return candidate;
  if (EXPLICIT_MODULE_EXTENSIONS.has(extname(candidate))) return null;
  for (const extension of MODULE_EXTENSIONS) {
    const file = candidate + extension;
    if (isFile(file)) return file;
  }
  if (statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true) {
    for (const extension of MODULE_EXTENSIONS) {
      const file = join(candidate, `index${extension}`);
      if (isFile(file)) return file;
    }
  }
  return null;
}

function readSharedPathMappings(): PathMapping[] {
  const errors: ParseError[] = [];
  const config = parseJsonc(readFileSync(join(WEB_ROOT, 'tsconfig.json'), 'utf8'), errors, {
    allowTrailingComma: true,
  }) as { compilerOptions?: { paths?: Record<string, string[]> } };
  expect(errors).toEqual([]);
  return Object.entries(config.compilerOptions?.paths ?? {})
    .filter(([, targets]) =>
      targets.some(target => {
        const resolvedTarget = resolve(WEB_ROOT, target.replace('*', ''));
        return resolvedTarget === SHARED_ROOT || resolvedTarget.startsWith(`${SHARED_ROOT}/`);
      })
    )
    .map(([pattern, targets]) => ({ pattern, targets }));
}

function patternMatches(pattern: string, specifier: string): boolean {
  const star = pattern.indexOf('*');
  if (star === -1) return pattern === specifier;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return (
    specifier.length >= prefix.length + suffix.length &&
    specifier.startsWith(prefix) &&
    specifier.endsWith(suffix)
  );
}

function resolveSharedAlias(specifier: string, mappings: PathMapping[]): string | null {
  for (const { pattern, targets } of mappings) {
    if (!patternMatches(pattern, specifier)) continue;
    const target = targets[0];
    if (!target) continue;
    const star = pattern.indexOf('*');
    const substituted =
      star === -1
        ? target
        : (() => {
            const prefix = pattern.slice(0, star);
            const suffix = pattern.slice(star + 1);
            const wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
            return target.replace('*', wildcard);
          })();
    return resolveModule(resolve(WEB_ROOT, substituted));
  }
  return null;
}

function valueImportSpecifiers(filename: string, source: string): string[] {
  const parsed = parseSync(filename, source);
  expect(parsed.errors, `${relative(REPO_ROOT, filename)} parses`).toEqual([]);
  const specifiers: string[] = [];
  const visitor = new Visitor({
    ImportDeclaration(node: ImportDeclaration) {
      if (node.importKind === 'type') return;
      if (
        node.specifiers.length > 0 &&
        node.specifiers.every(
          specifier => specifier.type === 'ImportSpecifier' && specifier.importKind === 'type'
        )
      ) {
        return;
      }
      specifiers.push(node.source.value);
    },
    ExportNamedDeclaration(node: ExportNamedDeclaration) {
      if (!node.source || node.exportKind === 'type') return;
      if (
        node.specifiers.length > 0 &&
        node.specifiers.every(specifier => specifier.exportKind === 'type')
      ) {
        return;
      }
      specifiers.push(node.source.value);
    },
    ExportAllDeclaration(node: ExportAllDeclaration) {
      if (node.exportKind === 'type') return;
      specifiers.push(node.source.value);
    },
    ImportExpression(node: ImportExpression) {
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') {
        specifiers.push(node.source.value);
      }
    },
  });
  visitor.visit(parsed.program);
  return specifiers;
}

function webSourceFiles(): string[] {
  const files: string[] = [];
  const directories = [join(WEB_ROOT, 'src')];
  while (directories.length > 0) {
    const directory = directories.pop();
    if (!directory) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'tests' || entry.name === '__tests__') {
          continue;
        }
        directories.push(path);
      } else if (SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
        files.push(path);
      }
    }
  }
  return files;
}

describe('environment build status contracts', () => {
  it('links the web app to the canonical sandbox-sdk module', () => {
    const mappings = readSharedPathMappings();
    expect(mappings.length).toBeGreaterThan(0);
    const entry = resolveSharedAlias('@cloud-agent-shared/environment-build-status', mappings);
    expect(entry).toBe(join(SHARED_ROOT, 'environment-build-status.ts'));
    if (entry === null) throw new Error('the web app must resolve @cloud-agent-shared modules');

    const seen = new Set<string>();
    const unresolved: string[] = [];
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const specifier of valueImportSpecifiers(file, readFileSync(file, 'utf8'))) {
        const target = specifier.startsWith('.')
          ? resolveModule(resolve(dirname(file), specifier))
          : resolveSharedAlias(specifier, mappings);
        if (specifier.startsWith('.') || target !== null) {
          if (target === null) {
            unresolved.push(`${relative(REPO_ROOT, file)} -> ${specifier}`);
          } else {
            visit(target);
          }
        }
      }
    };

    visit(entry);
    const aliasPrefixes = mappings
      .map(({ pattern }) => pattern.split('*')[0])
      .filter(prefix => prefix.length > 0);
    let webModules = 0;
    for (const file of webSourceFiles()) {
      const source = readFileSync(file, 'utf8');
      if (!aliasPrefixes.some(prefix => source.includes(prefix))) continue;
      webModules += 1;
      for (const specifier of valueImportSpecifiers(file, source)) {
        if (!mappings.some(({ pattern }) => patternMatches(pattern, specifier))) continue;
        const target = resolveSharedAlias(specifier, mappings);
        if (target === null) {
          unresolved.push(`${relative(REPO_ROOT, file)} -> ${specifier}`);
        } else {
          visit(target);
        }
      }
    }

    expect(webModules).toBeGreaterThan(0);
    expect(unresolved).toEqual([]);
    expect(seen.has(SANDBOX_SDK_STATUS)).toBe(true);
  });

  it('reuses the canonical sandbox-sdk schemas instead of copying them', () => {
    expect(shared.ENVIRONMENT_BUILD_PUBLIC_STATES).toBe(canonical.ENVIRONMENT_BUILD_PUBLIC_STATES);
    expect(shared.ENVIRONMENT_BUILD_OUTCOMES).toBe(canonical.ENVIRONMENT_BUILD_OUTCOMES);
    expect(shared.ENVIRONMENT_BUILD_ACTIVE_STATES).toBe(canonical.ENVIRONMENT_BUILD_ACTIVE_STATES);
    expect(shared.ENVIRONMENT_BUILD_TERMINAL_STATES).toBe(
      canonical.ENVIRONMENT_BUILD_TERMINAL_STATES
    );
    expect(shared.isEnvironmentBuildActive).toBe(canonical.isEnvironmentBuildActive);
    expect(shared.isEnvironmentBuildTerminal).toBe(canonical.isEnvironmentBuildTerminal);
    expect(shared.environmentBuildSummarySchema).toBe(canonical.environmentBuildSummarySchema);
    expect(shared.environmentSnapshotSummarySchema).toBe(
      canonical.environmentSnapshotSummarySchema
    );
    expect(shared.environmentBuildStatusSchema).toBe(canonical.environmentBuildStatusSchema);
    expect(shared.environmentBuildLogsSchema).toBe(canonical.environmentBuildLogsSchema);
    expect(shared.environmentBuildAcceptedSchema).toBe(canonical.environmentBuildAcceptedSchema);
    expect(shared.environmentBuildCancelResultSchema).toBe(
      canonical.environmentBuildCancelResultSchema
    );
    expect(shared.ENVIRONMENT_BUILD_STAGE_CODES).toBe(canonical.ENVIRONMENT_BUILD_STAGE_CODES);
    expect(shared.ENVIRONMENT_BUILD_FAILURE_REASONS).toBe(
      canonical.ENVIRONMENT_BUILD_FAILURE_REASONS
    );
    expect(shared.ENVIRONMENT_BUILD_FAILURE_CODES).toBe(canonical.ENVIRONMENT_BUILD_FAILURE_CODES);
    expect(shared.classifyEnvironmentBuildStage).toBe(canonical.classifyEnvironmentBuildStage);
    expect(shared.classifyEnvironmentBuildFailure).toBe(canonical.classifyEnvironmentBuildFailure);
    expect(shared.classifyEnvironmentBuildAction).toBe(canonical.classifyEnvironmentBuildAction);
    expect(sdk.ENVIRONMENT_BUILD_STAGE_CODES).toBe(canonical.ENVIRONMENT_BUILD_STAGE_CODES);
    expect(sdk.ENVIRONMENT_BUILD_FAILURE_REASONS).toBe(canonical.ENVIRONMENT_BUILD_FAILURE_REASONS);
    expect(sdk.ENVIRONMENT_BUILD_FAILURE_CODES).toBe(canonical.ENVIRONMENT_BUILD_FAILURE_CODES);
    expect(sdk.classifyEnvironmentBuildStage).toBe(canonical.classifyEnvironmentBuildStage);
    expect(sdk.classifyEnvironmentBuildFailure).toBe(canonical.classifyEnvironmentBuildFailure);
    expect(sdk.classifyEnvironmentBuildAction).toBe(canonical.classifyEnvironmentBuildAction);
  });

  it('keeps the isolated wrapper runner vocabulary aligned with the canonical constants', () => {
    expect(protocol.ENVIRONMENT_BUILD_RUNNER_STEPS).toEqual(
      canonical.ENVIRONMENT_BUILD_RUNNER_STEPS
    );
    expect(protocol.ENVIRONMENT_BUILD_RUNNER_FAILURES).toEqual(
      canonical.ENVIRONMENT_BUILD_RUNNER_FAILURES
    );
    for (const step of canonical.ENVIRONMENT_BUILD_RUNNER_STEPS) {
      expect(canonical.ENVIRONMENT_BUILD_STEPS).toContain(step);
    }
    for (const reason of canonical.ENVIRONMENT_BUILD_RUNNER_FAILURES) {
      expect(canonical.ENVIRONMENT_BUILD_FAILURE_REASONS).toContain(reason);
    }
  });

  it('defines one canonical descriptor partition for stages, failures and actions', () => {
    expect(new Set(canonical.ENVIRONMENT_BUILD_STAGE_CODES).size).toBe(
      canonical.ENVIRONMENT_BUILD_STAGE_CODES.length
    );
    expect(new Set(canonical.ENVIRONMENT_BUILD_FAILURE_REASONS).size).toBe(
      canonical.ENVIRONMENT_BUILD_FAILURE_REASONS.length
    );
    expect(new Set(canonical.ENVIRONMENT_BUILD_FAILURE_CODES).size).toBe(
      canonical.ENVIRONMENT_BUILD_FAILURE_CODES.length
    );
    expect(canonical.ENVIRONMENT_BUILD_FAILURE_CODES).toEqual([
      ...canonical.ENVIRONMENT_BUILD_FAILURE_REASONS,
      'runtime',
      'unknown',
    ]);
    for (const reason of canonical.ENVIRONMENT_BUILD_FAILURE_REASONS) {
      expect(canonical.classifyEnvironmentBuildFailure(reason)).toBe(reason);
    }
    expect(canonical.classifyEnvironmentBuildFailure(null)).toBeNull();
    expect(canonical.classifyEnvironmentBuildFailure('runtime_cli_probe_failed')).toBe('runtime');
    expect(canonical.classifyEnvironmentBuildFailure('future_reason')).toBe('unknown');
  });

  it('defines one canonical lifecycle partition and predicate behaviour', () => {
    expect(canonical.ENVIRONMENT_BUILD_PUBLIC_STATES).toEqual([
      'queued',
      'preparing',
      'capturing',
      'publishing',
      'stopping',
      'succeeded',
      'failed',
      'canceled',
      'obsolete',
    ]);
    expect(canonical.ENVIRONMENT_BUILD_OUTCOMES).toEqual([
      'succeeded',
      'failed',
      'canceled',
      'obsolete',
    ]);
    expect(canonical.ENVIRONMENT_BUILD_TERMINAL_STATES).toBe(canonical.ENVIRONMENT_BUILD_OUTCOMES);
    expect(canonical.ENVIRONMENT_BUILD_ACTIVE_STATES).toEqual(
      canonical.ENVIRONMENT_BUILD_PUBLIC_STATES.filter(
        state => !(canonical.ENVIRONMENT_BUILD_OUTCOMES as readonly string[]).includes(state)
      )
    );
    expect(
      new Set([
        ...canonical.ENVIRONMENT_BUILD_ACTIVE_STATES,
        ...canonical.ENVIRONMENT_BUILD_TERMINAL_STATES,
      ])
    ).toEqual(new Set(canonical.ENVIRONMENT_BUILD_PUBLIC_STATES));
    expect(
      canonical.ENVIRONMENT_BUILD_ACTIVE_STATES.filter(state =>
        (canonical.ENVIRONMENT_BUILD_TERMINAL_STATES as readonly string[]).includes(state)
      )
    ).toEqual([]);
    for (const state of canonical.ENVIRONMENT_BUILD_PUBLIC_STATES) {
      const terminal = (canonical.ENVIRONMENT_BUILD_OUTCOMES as readonly string[]).includes(state);
      expect(canonical.isEnvironmentBuildTerminal(state)).toBe(terminal);
      expect(canonical.isEnvironmentBuildActive(state)).toBe(!terminal);
      expect(shared.isEnvironmentBuildActive(state)).toBe(!terminal);
      expect(shared.isEnvironmentBuildTerminal(state)).toBe(terminal);
    }
  });

  it('rejects unexpected fields on the shared strict schemas', () => {
    expect(shared.environmentBuildAcceptedSchema.safeParse(accepted).success).toBe(true);
    expect(
      shared.environmentBuildAcceptedSchema.safeParse({ ...accepted, extra: true }).success
    ).toBe(false);
    expect(
      environmentBuildRequestResultSchema.safeParse({ ...accepted, extra: true }).success
    ).toBe(false);
    expect(
      shared.environmentBuildCancelResultSchema.safeParse({ status: 'canceled', extra: true })
        .success
    ).toBe(false);
  });
});
