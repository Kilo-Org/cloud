import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import * as canonical from '../../../../packages/sandbox-sdk/src/environment-build-status.js';
import * as shared from './environment-build-status.js';
import { environmentBuildRequestResultSchema } from './environment-build-status.js';

const accepted = {
  status: 'accepted' as const,
  buildId: '00000000-0000-4000-8000-0000000000b1',
  created: true,
};

const sharedSourceFile = fileURLToPath(new URL('./environment-build-status.ts', import.meta.url));
const sourceExtensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json'];

function resolvesAsWritten(specifier: string): boolean {
  const target = resolve(dirname(sharedSourceFile), specifier);
  if (extname(specifier)) return existsSync(target);
  return sourceExtensions.some(extension => existsSync(`${target}${extension}`));
}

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

  it('resolves every relative runtime import without a .js to .ts extension rewrite', () => {
    const parsed = parseSync(sharedSourceFile, readFileSync(sharedSourceFile, 'utf8'));
    expect(parsed.errors).toEqual([]);

    const specifiers = new Set<string>();
    for (const imported of parsed.module.staticImports) {
      if (!imported.entries.some(entry => !entry.isType)) continue;
      if (imported.moduleRequest.value.startsWith('.')) {
        specifiers.add(imported.moduleRequest.value);
      }
    }
    for (const exported of parsed.module.staticExports) {
      for (const entry of exported.entries) {
        if (entry.isType || !entry.moduleRequest) continue;
        if (entry.moduleRequest.value.startsWith('.')) {
          specifiers.add(entry.moduleRequest.value);
        }
      }
    }

    expect(specifiers.size).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(resolvesAsWritten(specifier), `${specifier} must resolve as written`).toBe(true);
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
