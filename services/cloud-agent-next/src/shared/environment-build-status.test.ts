import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as canonical from '../../../../packages/sandbox-sdk/src/environment-build-status.js';
import * as shared from './environment-build-status.js';
import { environmentBuildRequestResultSchema } from './environment-build-status.js';

const sourceFile = fileURLToPath(new URL('./environment-build-status.ts', import.meta.url).href);
const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/gm;

function resolvesForBundler(fromFile: string, specifier: string): boolean {
  const base = resolve(dirname(fromFile), specifier);
  if (existsSync(base) && statSync(base).isFile()) return true;
  return existsSync(`${base}.ts`) && statSync(`${base}.ts`).isFile();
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

  it('uses relative imports the web bundler can resolve into the sandbox SDK source', () => {
    const specifiers = Array.from(
      readFileSync(sourceFile, 'utf8').matchAll(RELATIVE_IMPORT),
      ([, specifier]) => specifier
    ).filter(specifier => specifier.startsWith('.'));
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter(specifier => !resolvesForBundler(sourceFile, specifier))).toEqual([]);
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
