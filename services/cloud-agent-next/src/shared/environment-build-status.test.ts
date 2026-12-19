import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import * as canonical from '../../../../packages/sandbox-sdk/src/environment-build-status.js';
import * as shared from './environment-build-status.js';
import { environmentBuildRequestResultSchema } from './environment-build-status.js';

const SHARED_ENTRY = fileURLToPath(new URL('./environment-build-status.ts', import.meta.url).href);

function resolveLocalSource(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

type AstNode = { type: string; start: number; end: number; [key: string]: unknown };

/**
 * Reads local module specifiers through the repository's Oxc parser, so
 * comments, string literals and semicolon-free statements cannot be mistaken
 * for imports. Covers static import/export declarations (including type-only
 * and side-effect forms) and dynamic `import()` calls.
 */
function localSpecifiers(file: string): string[] {
  const { program, errors } = parseSync(file, readFileSync(file, 'utf8'));
  if (errors.length > 0) {
    throw new Error(`${file}: cannot parse: ${errors[0]?.message}`);
  }
  const specifiers: string[] = [];
  const visit = (node: AstNode): void => {
    if (
      node.type === 'ImportDeclaration' ||
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportAllDeclaration' ||
      node.type === 'ImportExpression'
    ) {
      const source = node.source as { value?: unknown } | null | undefined;
      if (typeof source?.value === 'string' && source.value.startsWith('.')) {
        specifiers.push(source.value);
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child !== null && typeof child === 'object' && 'type' in child) {
            visit(child as AstNode);
          }
        }
      } else if (value !== null && typeof value === 'object' && 'type' in value) {
        visit(value as AstNode);
      }
    }
  };
  visit(program as unknown as AstNode);
  return specifiers;
}

/**
 * Resolves local import specifiers the way the web build does: an explicit
 * `.js` suffix names that exact file, it is not rewritten to a `.ts` source.
 */
function unresolvedLocalImports(entry: string): string[] {
  const unresolved: string[] = [];
  const visited = new Set<string>();
  const pending = [entry];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const specifier of localSpecifiers(file)) {
      const target = resolveLocalSource(file, specifier);
      if (target === null) {
        unresolved.push(`${relative(dirname(entry), file)} -> ${specifier}`);
      } else {
        pending.push(target);
      }
    }
  }
  return unresolved;
}

const accepted = {
  status: 'accepted' as const,
  buildId: '00000000-0000-4000-8000-0000000000b1',
  created: true,
};

describe('environment build status contracts', () => {
  it('reuses the canonical sandbox-sdk schemas instead of copying them', () => {
    expect(shared.ENVIRONMENT_BUILD_PUBLIC_STATES).toBe(canonical.ENVIRONMENT_BUILD_PUBLIC_STATES);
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
  });

  it('keeps every local import from this entry resolvable by the web build', () => {
    expect(unresolvedLocalImports(SHARED_ENTRY)).toEqual([]);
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
