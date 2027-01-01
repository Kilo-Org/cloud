// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  SYSTEM_SEARCH_APP_GROUP_PREFIX,
  SYSTEM_SEARCH_APP_SCHEME_PREFIX,
  SYSTEM_SEARCH_MOVED_HREF_PREFIXES,
} from './src/system-search-contract';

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

/** The declaration of a top-level `fun name(...)`, up to the next top-level declaration. */
function topLevelFunctionBody(name: string): string {
  const marker = new RegExp(
    `^(?:(?:private|internal|public|override|suspend|inline)\\s+)*fun\\s+${name}\\s*\\(`,
    'm'
  );
  const match = marker.exec(MODULE_SOURCE);
  expect(match).not.toBeNull();
  if (!match) {
    return '';
  }
  const start = match.index;
  const lineEnd = MODULE_SOURCE.indexOf('\n', start);
  const afterFirstLine = lineEnd === -1 ? MODULE_SOURCE.length : lineEnd + 1;
  const next =
    /^(?:(?:private|internal|public|override|suspend|inline|operator|infix|tailrec|external|const|lateinit|open|abstract|final|actual|expect)\s+)*(?:fun|val|var|class|object|interface|typealias)\b/m.exec(
      MODULE_SOURCE.slice(afterFirstLine)
    );
  return MODULE_SOURCE.slice(start, next ? afterFirstLine + next.index : undefined);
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

/** The body of the `OnDestroy { ... }` handler inside `definition`. */
function onDestroyBody(): string {
  const marker = 'OnDestroy {';
  const start = MODULE_SOURCE.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = MODULE_SOURCE.indexOf('\n    }\n', start);
  expect(end).toBeGreaterThan(start);
  return MODULE_SOURCE.slice(start, end);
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

/** The body of a top-level `private class Name`. */
function classBody(name: string): string {
  const start = MODULE_SOURCE.indexOf(`private class ${name}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = MODULE_SOURCE.indexOf('\n}\n', start);
  expect(end).toBeGreaterThan(start);
  return MODULE_SOURCE.slice(start, end);
}

/** One method body inside a class body, up to the next indented method declaration. */
function methodBody(scope: string, marker: string): string {
  const start = scope.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = scope.slice(start + marker.length).search(/\n {2}(?:private |override )fun /);
  const end = next === -1 ? scope.length : start + marker.length + next;
  return scope.slice(start, end);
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

describe('AppSearch schema descriptor', () => {
  it('defines the platform and Jetpack schema from one shared field list', () => {
    expect(MODULE_SOURCE).toMatch(/\bval\s+SCHEMA_FIELDS\b/);
    const platform = topLevelFunctionBody('platformSchema');
    expect(platform).toMatch(/\bSCHEMA_FIELDS\b/);
    expect(platform).toMatch(/\bplatformStringProperty\s*\(/);
    expect(platform).not.toMatch(/\bPROPERTY_/);
    const jetpack = topLevelFunctionBody('jetpackSchema');
    expect(jetpack).toMatch(/\bSCHEMA_FIELDS\b/);
    expect(jetpack).toMatch(/\bjetpackStringProperty\s*\(/);
    expect(jetpack).not.toMatch(/\bPROPERTY_/);
  });

  it('preserves the stored property cardinality and searchability contract', () => {
    const fields = [...MODULE_SOURCE.matchAll(/SchemaField\s*\(\s*(\bPROPERTY_\w+)([^)]*)\)/g)].map(
      ([, name, args = '']) => {
        const positional = args.split(',');
        const repeated = /\brepeated\s*=\s*(true|false)\b/.exec(args)?.[1] ?? positional[1]?.trim();
        const searchable =
          /\bsearchable\s*=\s*(true|false)\b/.exec(args)?.[1] ?? positional[2]?.trim();
        return [name, repeated === 'true', searchable === 'true'];
      }
    );
    expect(fields).toEqual([
      ['PROPERTY_ID', false, false],
      ['PROPERTY_TITLE', false, true],
      ['PROPERTY_DESCRIPTION', false, true],
      ['PROPERTY_KEYWORDS', true, true],
      ['PROPERTY_FINGERPRINT', false, false],
      ['PROPERTY_ROUTE', false, false],
    ]);
    for (const kind of ['platform', 'jetpack']) {
      const body = topLevelFunctionBody(`${kind}StringProperty`);
      expect(body).toMatch(/\brepeated\b/);
      expect(body).toMatch(/\bsearchable\b/);
      expect(body).toContain('CARDINALITY_REPEATED');
      expect(body).toContain('CARDINALITY_OPTIONAL');
      expect(body).toContain('INDEXING_TYPE_PREFIXES');
      expect(body).toContain('INDEXING_TYPE_NONE');
      expect(body).toContain('TOKENIZER_TYPE_PLAIN');
      expect(body).toMatch(/if\s*\([^)]*\bsearchable\b[^)]*\)\s*\{[\s\S]*?setTokenizerType\s*\(/);
    }
  });

  it('writes and reads both stores through the shared document helpers', () => {
    const setProperties = topLevelFunctionBody('setDocumentProperties');
    for (const property of [
      'PROPERTY_ID',
      'PROPERTY_TITLE',
      'PROPERTY_DESCRIPTION',
      'PROPERTY_KEYWORDS',
      'PROPERTY_FINGERPRINT',
      'PROPERTY_ROUTE',
    ]) {
      expect(setProperties).toContain(property);
    }
    for (const kind of ['platform', 'jetpack']) {
      const document = topLevelFunctionBody(`${kind}Document`);
      expect(document).toMatch(/\bsetDocumentProperties\s*\(/);
      expect(document).toMatch(/\.setPropertyString\s*\(/);
      const storedName = `stored${kind.charAt(0).toUpperCase()}${kind.slice(1)}Document`;
      const stored = topLevelFunctionBody(storedName);
      expect(stored).toMatch(/\bstoredDocument\s*\(/);
      expect(stored).toMatch(/\.getPropertyString\s*\(/);
    }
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

  it('reconciles the persisted ledger with AppSearch before trusting it in a new process', () => {
    const body = memberFunctionBody('indexedFingerprintsLocked');
    const guardIndex = body.indexOf('if (ledgerReconciled)');
    const parseIndex = body.indexOf('FingerprintLedger.parse');
    const seedIndex = body.indexOf('backend.stored().associate { it.id to it.fingerprint }');
    expect(guardIndex).toBeGreaterThanOrEqual(0);
    expect(parseIndex).toBeGreaterThan(guardIndex);
    expect(seedIndex).toBeGreaterThan(parseIndex);
    expect(body).toContain('ledgerReconciled = true');
  });

  it('updates ledger only after mutations and discards it on ambiguous failure', () => {
    const body = memberFunctionBody('applyUpdateLocked');
    const putIndex = body.indexOf('backend.put(documents)');
    const removeIndex = body.indexOf('backend.remove(removeIds)');
    const catchIndex = body.indexOf('catch (error: Throwable)');
    const updateIndex = body.indexOf('FingerprintLedger.of(existing.snapshot())');
    const persistIndex = body.indexOf('persistLedger', updateIndex);
    const cachePutIndex = body.indexOf('ledgerCache.put(updated.snapshot())', persistIndex);
    expect(body).toContain('synchronized(indexLock)');
    expect(putIndex).toBeGreaterThanOrEqual(0);
    expect(removeIndex).toBeGreaterThan(putIndex);
    expect(catchIndex).toBeGreaterThan(removeIndex);
    expect(updateIndex).toBeGreaterThan(catchIndex);
    expect(persistIndex).toBeGreaterThan(updateIndex);
    expect(cachePutIndex).toBeGreaterThan(persistIndex);
    expect(body).not.toContain('ledgerCache.invalidate()');
    const failureBranch = body.slice(catchIndex, updateIndex);
    expect(failureBranch).toContain('discardLedger(preferences)');
    expect(failureBranch).not.toContain('persistLedger');
  });

  it('repopulates the ledger cache in place after a successful sync', () => {
    const body = memberFunctionBody('applyUpdateLocked');
    const persistIndex = body.indexOf('persistLedger(preferences, updated)');
    const cachePut = 'ledgerCache.put(updated.snapshot())';
    const cachePutIndex = body.indexOf(cachePut);
    expect(persistIndex).toBeGreaterThanOrEqual(0);
    expect(cachePutIndex).toBeGreaterThan(persistIndex);
    expect(body.indexOf(cachePut, cachePutIndex + cachePut.length)).toBe(-1);
    const afterCachePut = body.slice(cachePutIndex + cachePut.length);
    expect(afterCachePut).not.toContain('ledgerCache.invalidate()');
    expect(afterCachePut).not.toContain('ledgerReconciled');
    expect(body).toContain('if (existing != null)');
  });

  it('does not re-parse the persisted ledger after a sync/read cycle', () => {
    // Model the cache contract: an in-place put after sync means the following
    // read returns the updated snapshot without parsing SharedPreferences.
    const body = memberFunctionBody('applyUpdateLocked');
    const readBody = memberFunctionBody('indexedFingerprintsLocked');
    const refreshesCache = body.includes('ledgerCache.put(updated.snapshot())');
    const cacheIndex = readBody.indexOf('ledgerCache.get()');
    const parseIndex = readBody.indexOf('FingerprintLedger.parse');
    expect(cacheIndex).toBeGreaterThanOrEqual(0);
    expect(parseIndex).toBeGreaterThanOrEqual(0);
    expect(cacheIndex).toBeLessThan(parseIndex);
    let parseCount = 0;
    let cache: Map<string, string> | null = null;
    const parse = (serialized: string): Map<string, string> => {
      parseCount += 1;
      return new Map(
        serialized.split('\n').map(line => {
          const separator = line.indexOf('=');
          return [line.slice(0, separator), line.slice(separator + 1)] as const;
        })
      );
    };
    const read = (serialized: string): Map<string, string> => {
      if (cache) {
        return cache;
      }
      cache = parse(serialized);
      return cache;
    };
    const applyUpdate = (serialized: string, id: string, fingerprint: string): string => {
      const existing = read(serialized);
      const updated = new Map([...existing, [id, fingerprint] as const]);
      const nextSerialized = [...updated.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${value}`)
        .join('\n');
      cache = refreshesCache ? updated : null;
      return nextSerialized;
    };
    let serialized = 'entry0=0';
    read(serialized);
    for (let cycle = 1; cycle <= 5; cycle += 1) {
      serialized = applyUpdate(serialized, 'entry0', String(cycle));
      read(serialized);
    }
    expect(parseCount).toBe(1);
  });

  it('requires persistence preferences before mutating the index', () => {
    const applyBody = memberFunctionBody('applyUpdateLocked');
    const applyPreferences = applyBody.indexOf('requirePreferences()');
    const applyMutation = applyBody.indexOf('backend.put(documents)');
    expect(applyPreferences).toBeGreaterThanOrEqual(0);
    expect(applyPreferences).toBeLessThan(applyMutation);

    const clearBody = memberFunctionBody('clearLocked');
    const clearPreferences = clearBody.indexOf('requirePreferences()');
    const clearMutation = clearBody.indexOf('backend.clear()');
    expect(clearPreferences).toBeGreaterThanOrEqual(0);
    expect(clearPreferences).toBeLessThan(clearMutation);
  });

  it('keeps an uninitialized ledger uninitialized across applyUpdate', () => {
    const body = memberFunctionBody('applyUpdateLocked');
    expect(body).toContain('readInitializedLedger');
    expect(body).not.toContain('indexedFingerprintsLocked');
  });

  it('resets the ledger to empty only after clear succeeds and discards it on failure', () => {
    const body = memberFunctionBody('clearLocked');
    const clearIndex = body.indexOf('backend.clear()');
    const catchIndex = body.indexOf('catch (error: Throwable)');
    const persistIndex = body.indexOf('persistLedger');
    expect(body).toContain('synchronized(indexLock)');
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(catchIndex).toBeGreaterThan(clearIndex);
    expect(persistIndex).toBeGreaterThan(catchIndex);
    expect(body).toContain('FingerprintLedger.empty()');
    expect(body).toContain('ledgerCache.invalidate()');
    const failureBranch = body.slice(catchIndex, persistIndex);
    expect(failureBranch).toContain('discardLedger(preferences)');
  });

  it('clears the pending-route slot and spends the launch tap on clear entry and exit', () => {
    const body = memberFunctionBody('clearLocked');
    const entryClear = body.indexOf('clearPendingRouteState()');
    const clearIndex = body.indexOf('backend.clear()');
    const finallyIndex = body.indexOf('finally');
    expect(entryClear).toBeGreaterThanOrEqual(0);
    expect(entryClear).toBeLessThan(clearIndex);
    expect(finallyIndex).toBeGreaterThan(clearIndex);
    expect(body.slice(finallyIndex)).toContain('clearPendingRouteState()');

    const stateBody = memberFunctionBody('clearPendingRouteState');
    expect(stateBody).toContain('launchIntentRead = true');
    expect(stateBody).toContain('intent.data = null');
    expect(stateBody).toContain('synchronized(pendingRouteLock)');
    expect(stateBody).toContain('removePendingRoute()');

    const removeStart = MODULE_SOURCE.indexOf(
      'private fun SharedPreferences.Editor.removePendingRoute()'
    );
    expect(removeStart).toBeGreaterThanOrEqual(0);
    const removeBody = MODULE_SOURCE.slice(
      removeStart,
      MODULE_SOURCE.indexOf('\n/**', removeStart)
    );
    for (const key of [
      'PENDING_ROUTE_KEY',
      'PENDING_ROUTE_WRITTEN_AT_KEY',
      'PENDING_ROUTE_WRITTEN_WALL_KEY',
      'PENDING_ROUTE_BOOT_AT_KEY',
    ]) {
      expect(removeBody).toContain(key);
    }
  });

  it('bounds the ledger cache and invalidates it on lifecycle events', () => {
    expect(MODULE_SOURCE).toContain('entries.size > maxEntries');
    expect(MODULE_SOURCE).toContain('now() - cachedAt > ttlMs');
    const destroyBody = onDestroyBody();
    expect(destroyBody).toContain('ledgerCache.invalidate()');
    expect(destroyBody).toContain('ledgerReconciled = false');
    expect(MODULE_SOURCE).toMatch(
      /private val ledgerCache = FingerprintLedgerCache\([\s\S]*?maxEntries = FINGERPRINT_CACHE_MAX_ENTRIES[\s\S]*?ttlMs = FINGERPRINT_CACHE_TTL_MS/
    );
  });

  it('keeps resolveRoute on one bounded document-id batch instead of enumerating AppSearch', () => {
    const body = memberFunctionBody('resolveRoute');
    expect(body).toContain('backend.storedByIds(candidateDocumentIds(identifier))');
    expect(body).not.toContain('backend.stored()');
    expect(body).not.toContain('.search(');
    expect(body.match(/backend\.storedByIds\(/g)).toHaveLength(1);
  });

  it('uses GetByDocumentIdRequest in both the platform and Jetpack backends', () => {
    const platformLookup = methodBody(
      classBody('PlatformSearchBackend'),
      'override fun storedByIds('
    );
    expect(platformLookup).toContain('GetByDocumentIdRequest.Builder(NAMESPACE)');
    expect(platformLookup).toContain('session.getByDocumentId(request, executor, callback)');
    expect(platformLookup).not.toContain('.search(');

    const jetpackLookup = methodBody(
      classBody('JetpackSearchBackend'),
      'override fun storedByIds('
    );
    expect(jetpackLookup).toContain('JetpackGetByIdRequest.Builder(NAMESPACE)');
    expect(jetpackLookup).toContain('session.getByDocumentIdAsync(request)');
    expect(jetpackLookup).not.toContain('.search(');

    expect(MODULE_SOURCE).toContain('import android.app.appsearch.GetByDocumentIdRequest');
    expect(MODULE_SOURCE).toContain(
      'import androidx.appsearch.app.GetByDocumentIdRequest as JetpackGetByIdRequest'
    );
  });

  it('treats RESULT_NOT_FOUND as no match while other batch failures still reject', () => {
    const platformLookup = methodBody(
      classBody('PlatformSearchBackend'),
      'override fun storedByIds('
    );
    const jetpackLookup = methodBody(
      classBody('JetpackSearchBackend'),
      'override fun storedByIds('
    );
    expect(jetpackLookup).toContain('RESULT_NOT_FOUND');
    expect(jetpackLookup).toContain('throw CodedException');

    const platformAwait = MODULE_SOURCE.slice(
      MODULE_SOURCE.indexOf('private fun awaitPlatformDocuments('),
      MODULE_SOURCE.indexOf('private fun <T> awaitPlatformResult(')
    );
    expect(platformLookup).toContain('awaitPlatformDocuments');
    expect(platformAwait).toContain('RESULT_NOT_FOUND');
    expect(platformAwait).toContain('platformFailure');
    expect(platformAwait).toContain('timeoutFailure()');
    expect(platformAwait).toContain('onSystemError');
  });

  it('keeps candidate ids bounded and preserves route resolution precedence', () => {
    expect(MODULE_SOURCE).toContain(
      'private const val APP_SCHEME_PREFIX = SystemSearchContract.APP_SCHEME_PREFIX'
    );
    expect(MODULE_SOURCE).toContain(
      'private const val APP_GROUP_PREFIX = SystemSearchContract.APP_GROUP_PREFIX'
    );
    expect(MODULE_SOURCE).not.toContain('"kiloapp://"');
    expect(MODULE_SOURCE).not.toContain('"/(app)/"');
    const body = memberFunctionBody('candidateDocumentIds');
    expect(body).toContain('linkedSetOf(identifier)');
    expect(body).toContain("identifier.indexOf('#')");
    expect(body).toContain('identifier.substring(qualifiedSeparator + 1)');
    expect(body).toContain('identifier.startsWith(APP_SCHEME_PREFIX)');
    expect(body).toContain('candidates += "$APP_GROUP_PREFIX$path"');
    expect(MODULE_SOURCE).toContain('SystemSearchContract.MOVED_HREF_PREFIXES');
    expect(body).toContain('SystemSearchContract.MOVED_HREF_PREFIXES');
    expect(MODULE_SOURCE).not.toContain('/(app)/(tabs)/(3_profile)/security-agent/');
    expect(MODULE_SOURCE).not.toContain('ERR_SYSTEM_SEARCH_TIMEOUT');
    expect(MODULE_SOURCE).not.toContain('ERR_SYSTEM_SEARCH_UNRESOLVED');

    // Deterministic model of the same constant-size candidate derivation and
    // existing match/return precedence.
    const appScheme = SYSTEM_SEARCH_APP_SCHEME_PREFIX;
    const appGroup = SYSTEM_SEARCH_APP_GROUP_PREFIX;
    const movedPrefixes = SYSTEM_SEARCH_MOVED_HREF_PREFIXES;
    const matchesSegmentPrefix = (path: string, prefix: string, offset = 0): boolean => {
      if (!path.startsWith(prefix, offset)) {
        return false;
      }
      const end = offset + prefix.length;
      return end === path.length || path[end] === '/' || path[end] === '?';
    };
    const candidateDocumentIds = (identifier: string): string[] => {
      const candidates = new Set([identifier]);
      const separator = identifier.indexOf('#');
      if (separator !== -1 && separator < identifier.length - 1) {
        candidates.add(identifier.slice(separator + 1));
      }
      if (identifier.startsWith(appScheme)) {
        const path = identifier.slice(appScheme.length);
        if (path.length > 0) {
          candidates.add(`${appGroup}${path}`);
        }
      }
      for (const candidate of new Set(candidates)) {
        for (const [legacy, canonical] of movedPrefixes) {
          if (matchesSegmentPrefix(candidate, canonical)) {
            candidates.add(`${legacy}${candidate.slice(canonical.length)}`);
          }
        }
      }
      return [...candidates];
    };
    const canonicalMovedHref = (id: string): string => {
      const separator = id.indexOf('#');
      let offset = -1;
      if (id.startsWith(appGroup)) {
        offset = 0;
      } else if (separator !== -1) {
        offset = separator + 1;
      }
      if (offset < 0) {
        return id;
      }
      for (const [legacy, canonical] of movedPrefixes) {
        if (matchesSegmentPrefix(id, legacy, offset)) {
          return `${id.slice(0, offset)}${canonical}${id.slice(offset + legacy.length)}`;
        }
      }
      return id;
    };
    type Doc = { id: string; route: string };
    const qualifiedId = (id: string) => `com.example$kilo-system-search/kilo#${id}`;
    const resolve = (identifier: string, docs: Doc[]): string | null => {
      const byId = new Map(docs.map(doc => [doc.id, doc]));
      const stored = candidateDocumentIds(identifier)
        .map(id => byId.get(id))
        .filter((doc): doc is Doc => doc !== undefined);
      if (identifier.startsWith(appScheme)) {
        return stored.some(doc => doc.route === identifier) ? identifier : null;
      }
      const canonicalIdentifier = canonicalMovedHref(identifier);
      const matched =
        stored.find(doc => doc.id === identifier || doc.route === identifier) ??
        stored.find(doc => qualifiedId(doc.id) === identifier) ??
        stored.find(
          doc =>
            canonicalMovedHref(doc.id) === canonicalIdentifier ||
            canonicalMovedHref(qualifiedId(doc.id)) === canonicalIdentifier
        );
      const matchedRoute = matched?.route;
      if (matchedRoute) {
        return matchedRoute;
      }
      return matched?.id ?? identifier;
    };

    const session: Doc = {
      id: '/(app)/agent-chat/session-1',
      route: 'kiloapp://agent-chat/session-1',
    };
    expect(resolve(session.route, [session])).toBe(session.route);
    expect(resolve('kiloapp://agent-chat/missing', [session])).toBeNull();
    expect(resolve(session.id, [session])).toBe(session.route);
    expect(resolve(qualifiedId(session.id), [session])).toBe(session.route);
    expect(resolve('/(app)/agent-chat/unknown', [session])).toBe('/(app)/agent-chat/unknown');

    const emptyRoute: Doc = { id: '/(app)/pr-review/owner/repo/1', route: '' };
    expect(resolve(emptyRoute.id, [emptyRoute])).toBe(emptyRoute.id);

    // Entries indexed before the security-agent route moved keep a legacy id
    // while their route carries the canonical link; taps on all canonical id
    // forms must still resolve to that screen until the next sync replaces it.
    const legacyFinding: Doc = {
      id: '/(app)/(tabs)/(3_profile)/security-agent/org/findings/f-1',
      route: 'kiloapp://security-agent/org/findings/f-1',
    };
    expect(resolve(legacyFinding.route, [legacyFinding])).toBe(legacyFinding.route);
    expect(resolve('/(app)/security-agent/org/findings/f-1', [legacyFinding])).toBe(
      legacyFinding.route
    );
    expect(resolve(qualifiedId('/(app)/security-agent/org/findings/f-1'), [legacyFinding])).toBe(
      legacyFinding.route
    );
    expect(resolve(legacyFinding.id, [legacyFinding])).toBe(legacyFinding.route);

    // Segment branches keep sibling routes outside the moved prefix untouched.
    const siblingFinding: Doc = {
      id: '/(app)/(tabs)/(3_profile)/security-agent-extra/org/findings/f-1',
      route: 'kiloapp://security-agent-extra/org/findings/f-1',
    };
    expect(canonicalMovedHref(siblingFinding.id)).toBe(siblingFinding.id);
    expect(resolve('/(app)/security-agent-extra/org/findings/f-1', [siblingFinding])).toBe(
      '/(app)/security-agent-extra/org/findings/f-1'
    );
    expect(candidateDocumentIds('/(app)/security-agent-extra/org/findings/f-1')).toEqual([
      '/(app)/security-agent-extra/org/findings/f-1',
    ]);

    const identifiers = [
      session.id,
      qualifiedId(session.id),
      session.route,
      '/(app)/security-agent/org/findings/f-1',
    ];
    for (const identifier of identifiers) {
      expect(candidateDocumentIds(identifier).length).toBeLessThanOrEqual(3);
    }
    // Resolution reads the same bounded candidate set no matter how large the index is.
    const smallIndex = [session];
    const largeIndex = Array.from({ length: 10_000 }, (_, index) => ({
      id: `/(app)/agent-chat/session-${index + 2}`,
      route: `kiloapp://agent-chat/session-${index + 2}`,
    }));
    const lookupWork = (docs: Doc[]): { reads: number; found: number } => {
      const byId = new Map(docs.map(doc => [doc.id, doc]));
      let reads = 0;
      let found = 0;
      for (const candidate of candidateDocumentIds(session.route)) {
        reads += 1;
        if (byId.get(candidate) !== undefined) {
          found += 1;
        }
      }
      return { reads, found };
    };
    expect(lookupWork([...largeIndex, ...smallIndex])).toEqual({ reads: 2, found: 1 });
    expect(lookupWork(smallIndex)).toEqual({ reads: 2, found: 1 });
  });
});
