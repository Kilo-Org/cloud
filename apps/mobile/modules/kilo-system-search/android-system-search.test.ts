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
const LEDGER_PATH = './android/src/main/java/expo/modules/kilosystemsearch/FingerprintLedger.kt';
const LEDGER_SOURCE = readFileSync(fileURLToPath(new URL(LEDGER_PATH, import.meta.url)), 'utf8');

/** One `AsyncFunction` registration from its declaration to the next one. */
function asyncFunctionSource(name: string): string {
  const marker = `AsyncFunction("${name}")`;
  const start = MODULE_SOURCE.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = MODULE_SOURCE.indexOf('\n    AsyncFunction(', start + marker.length);
  return MODULE_SOURCE.slice(start, next === -1 ? undefined : next);
}

/** The body of a private member function, up to the next declaration at that level. */
function privateFunctionSource(name: string): string {
  const start = MODULE_SOURCE.indexOf(`private fun ${name}(`);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = MODULE_SOURCE.indexOf('\n  private fun ', start + 1);
  const end = next === -1 ? MODULE_SOURCE.indexOf('\n}', start) : next;
  return MODULE_SOURCE.slice(start, end === -1 ? undefined : end);
}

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

describe('maintained fingerprint ledger', () => {
  it('answers indexedFingerprints from the ledger and only scans AppSearch to hydrate', () => {
    const body = asyncFunctionSource('indexedFingerprints');
    expect(body).toContain('synchronized(indexLock)');
    expect(body).toContain('fingerprints.readOrHydrate');
    expect(body).toContain('stored().associate { it.id to it.fingerprint }');
  });

  it('serializes applyUpdate under indexLock and commits the delta after put and remove', () => {
    const body = asyncFunctionSource('applyUpdate');
    expect(body).toContain('synchronized(indexLock)');
    const putAt = body.indexOf('backend.put(');
    const removeAt = body.indexOf('backend.remove(');
    const commitAt = body.indexOf('fingerprints.commitUpdate(');
    expect(putAt).toBeGreaterThanOrEqual(0);
    expect(removeAt).toBeGreaterThan(putAt);
    expect(commitAt).toBeGreaterThan(removeAt);
    expect(body).toContain('fingerprints.invalidate()');
  });

  it('serializes clear under indexLock and saves the empty ledger synchronously', () => {
    const body = asyncFunctionSource('clear');
    expect(body).toContain('synchronized(indexLock)');
    const clearAt = body.indexOf('backend.clear()');
    const commitAt = body.indexOf('fingerprints.commitClear()');
    expect(clearAt).toBeGreaterThanOrEqual(0);
    expect(commitAt).toBeGreaterThan(clearAt);
    expect(body).toContain('fingerprints.invalidate()');
    expect(LEDGER_SOURCE).toContain(
      'store.save(LedgerSnapshot(empty, timestamp), synchronous = true)'
    );
  });

  it('guards backend and ledger lifecycle under backendLock and releases ledger memory', () => {
    expect(MODULE_SOURCE).toContain('private val backendLock = Any()');
    expect(MODULE_SOURCE).toMatch(/get\(\) = synchronized\(backendLock\)/);
    expect(MODULE_SOURCE).toMatch(/synchronized\(backendLock\) \{\s*openedBackend\?\.close\(\)/);
    expect(MODULE_SOURCE).toContain('openedLedger?.releaseMemory()');
    expect(MODULE_SOURCE).toContain('openedLedger = null');
  });

  it('serializes OnDestroy with index operations under indexLock then backendLock', () => {
    const start = MODULE_SOURCE.indexOf('OnDestroy {');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = MODULE_SOURCE.slice(start);
    const indexLockAt = body.indexOf('synchronized(indexLock)');
    const backendLockAt = body.indexOf('synchronized(backendLock)');
    const closeAt = body.indexOf('openedBackend?.close()');
    expect(indexLockAt).toBeGreaterThanOrEqual(0);
    expect(backendLockAt).toBeGreaterThan(indexLockAt);
    expect(closeAt).toBeGreaterThan(backendLockAt);
  });

  it('opens the backend only inside readOrHydrate when a scan is needed', () => {
    const body = asyncFunctionSource('indexedFingerprints');
    expect(body).not.toContain('currentBackend');
    const hydrateAt = body.indexOf('readOrHydrate');
    const storedAt = body.indexOf('backend.stored()');
    expect(hydrateAt).toBeGreaterThanOrEqual(0);
    expect(storedAt).toBeGreaterThan(hydrateAt);
  });

  it('checks TTL freshness and preserves the hydration timestamp on incremental updates', () => {
    const start = LEDGER_SOURCE.indexOf('fun commitUpdate(');
    const end = LEDGER_SOURCE.indexOf('fun commitClear(', start);
    const body = LEDGER_SOURCE.slice(start, end);
    expect(body).toContain('if (!isFresh(updatedAtMs))');
    expect(body).toContain('store.save(LedgerSnapshot(next, updatedAtMs))');
  });

  it('bounds the ledger with a max entry cap and a 24-hour TTL with clock-skew guard', () => {
    expect(LEDGER_SOURCE).toMatch(/const val DEFAULT_MAX_ENTRIES = 10_000/);
    expect(LEDGER_SOURCE).toMatch(/const val DEFAULT_TTL_MS = 24 \* 60 \* 60 \* 1000L/);
    expect(LEDGER_SOURCE).toContain('age in 0..ttlMs');
    expect(LEDGER_SOURCE).toContain('scanned.size > maxEntries');
    expect(LEDGER_SOURCE).toContain('loaded.fingerprints.size <= maxEntries');
  });

  it('stores the ledger under dedicated keys and rejects non-string entries', () => {
    const start = MODULE_SOURCE.indexOf('private class SharedPreferencesLedgerStore');
    expect(start).toBeGreaterThanOrEqual(0);
    const next = MODULE_SOURCE.indexOf('\nprivate fun ', start + 1);
    const store = MODULE_SOURCE.slice(start, next === -1 ? undefined : next);
    expect(store).toContain('INDEXED_FINGERPRINTS_KEY');
    expect(store).toContain('INDEXED_FINGERPRINTS_UPDATED_AT_KEY');
    expect(store).toMatch(/json\.opt\(key\)/);
    expect(store).toContain('value !is String');
    expect(store).toContain('if (synchronous)');
    expect(store).toContain('editor.commit()');
    expect(store).not.toContain('PENDING_ROUTE');
  });

  it('keeps resolveRoute reading AppSearch directly and failing closed', () => {
    const body = privateFunctionSource('resolveRoute');
    expect(body).toContain('backend.stored()');
    expect(body).not.toContain('readOrHydrate');
    expect(body).toContain('UNRESOLVED_CODE');
  });
});
