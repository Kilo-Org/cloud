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

/** The body of an `AsyncFunction("name")` declaration. */
function asyncFunctionBody(name: string): string {
  const marker = `AsyncFunction("${name}")`;
  const start = MODULE_SOURCE.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = MODULE_SOURCE.indexOf('\n    }\n', start);
  expect(end).toBeGreaterThan(start);
  return MODULE_SOURCE.slice(start, end + '\n    }'.length);
}

/** The body of a member `private fun name(...)`, up to the next member declaration. */
function memberFunctionBody(name: string): string {
  const marker = `  private fun ${name}(`;
  const start = MODULE_SOURCE.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = MODULE_SOURCE.indexOf('\n  private fun ', start + 1);
  const override = MODULE_SOURCE.indexOf('\n  override fun ', start + 1);
  const end = [next, override].filter(index => index !== -1).sort((a, b) => a - b)[0];
  return MODULE_SOURCE.slice(start, end);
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

describe('indexed fingerprint ledger', () => {
  it('answers indexedFingerprints from the maintained ledger instead of scanning AppSearch', () => {
    const body = asyncFunctionBody('indexedFingerprints');
    expect(body).toContain('synchronized(indexLock)');
    expect(body).toContain('indexedFingerprintsLocked');
    expect(body).not.toMatch(/backend\.stored\(\)/);
  });

  it('persists the ledger under the shared preferences key', () => {
    expect(MODULE_SOURCE).toContain(
      'private const val INDEXED_FINGERPRINTS_KEY = "kilo-system-search-indexed-fingerprints"'
    );
  });

  it('seeds an absent or corrupt persisted ledger from AppSearch and persists it', () => {
    const body = memberFunctionBody('indexedFingerprintsLocked');
    expect(body).toContain('FingerprintLedger.parse');
    expect(body).toContain('backend.stored().associate { it.id to it.fingerprint }');
    expect(body).toContain('persistLedger');
    expect(body).toContain('ledgerCache.put');
  });

  it('updates ledger only after mutations and records additions on partial failure', () => {
    const body = memberFunctionBody('applyUpdateLocked');
    const putIndex = body.indexOf('backend.put(documents)');
    const removeIndex = body.indexOf('backend.remove(removeIds)');
    const persistIndex = body.indexOf('persistLedger');
    expect(body).toContain('synchronized(indexLock)');
    expect(body).toContain('putSucceeded');
    expect(body).toContain('ledgerCache.invalidate()');
    expect(putIndex).toBeGreaterThanOrEqual(0);
    expect(removeIndex).toBeGreaterThan(putIndex);
    expect(persistIndex).toBeGreaterThan(removeIndex);
  });

  it('keeps an uninitialized ledger uninitialized across applyUpdate', () => {
    const body = memberFunctionBody('applyUpdateLocked');
    expect(body).toContain('readInitializedLedger');
    expect(body).not.toContain('indexedFingerprintsLocked');
  });

  it('resets the ledger to empty only after clear succeeds', () => {
    const body = memberFunctionBody('clearLocked');
    const clearIndex = body.indexOf('backend.clear()');
    const persistIndex = body.indexOf('persistLedger');
    expect(body).toContain('synchronized(indexLock)');
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(persistIndex).toBeGreaterThan(clearIndex);
    expect(body).toContain('FingerprintLedger.empty()');
    expect(body).toContain('ledgerCache.invalidate()');
  });

  it('bounds the ledger cache and invalidates it on lifecycle events', () => {
    expect(MODULE_SOURCE).toContain('entries.size > maxEntries');
    expect(MODULE_SOURCE).toContain('now() - cachedAt > ttlMs');
    expect(MODULE_SOURCE).toMatch(/OnDestroy[\s\S]*?ledgerCache\.invalidate\(\)/);
    expect(MODULE_SOURCE).toMatch(
      /private val ledgerCache = FingerprintLedgerCache\([\s\S]*?maxEntries = FINGERPRINT_CACHE_MAX_ENTRIES[\s\S]*?ttlMs = FINGERPRINT_CACHE_TTL_MS/
    );
  });

  it('keeps resolveRoute reading AppSearch directly', () => {
    const body = memberFunctionBody('resolveRoute');
    expect(body).toContain('backend.stored()');
  });
});
