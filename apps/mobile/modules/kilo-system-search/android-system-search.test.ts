// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * `platformSchemaRequest` is native Kotlin, so this suite reads the source: the
 * indexed documents are private app data, and the schema must stay readable
 * only by the verified system search surface.
 */
const MODULE_PATH =
  './android/src/main/java/expo/modules/kilosystemsearch/KiloSystemSearchModule.kt';
const MODULE_SOURCE = readFileSync(fileURLToPath(new URL(MODULE_PATH, import.meta.url)), 'utf8');

/** The body of `platformSchemaRequest`, up to the next top-level declaration. */
function platformSchemaRequestBody(): string {
  const start = MODULE_SOURCE.indexOf('private fun platformSchemaRequest(');
  expect(start).toBeGreaterThanOrEqual(0);
  const next = MODULE_SOURCE.indexOf('\nprivate fun ', start + 1);
  return MODULE_SOURCE.slice(start, next === -1 ? undefined : next);
}

describe('platformSchemaRequest', () => {
  const body = platformSchemaRequestBody();

  it('restricts schema visibility to the Google search package', () => {
    expect(body).toMatch(
      /setSchemaTypeVisibilityForPackage\(\s*SCHEMA_TYPE,\s*true,\s*PackageIdentifier\(GLOBAL_SEARCH_PACKAGE,\s*certificate\)\s*\)/
    );
  });

  it('never marks the schema publicly visible', () => {
    expect(body).not.toContain('setPubliclyVisibleSchema');
    expect(MODULE_SOURCE).not.toContain('setPubliclyVisibleSchema');
  });

  it('keeps the schema displayed by system and forces overrides', () => {
    expect(body).toContain('setSchemaTypeDisplayedBySystem(SCHEMA_TYPE, true)');
    expect(body).toContain('setForceOverride(true)');
  });

  it('skips the grant when the search surface certificate is unavailable', () => {
    expect(body).toContain('globalSearchSurfaceCertificate(context)?.let { certificate ->');
  });
});
