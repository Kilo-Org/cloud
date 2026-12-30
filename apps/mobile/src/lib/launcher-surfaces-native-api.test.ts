/* eslint-disable import/no-nodejs-modules -- vitest-only guard, reads Kotlin sources under Node, never bundled into the app */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Source-contract guard for the Android launcher-surfaces module.
//
// Android Lint's NewApi check is the usual guard for a framework call above the
// app's minSdk: an unguarded call throws NoSuchMethodError on the oldest
// supported device instead of failing a build. This repository does not run
// lint on the native projects (its classpath cannot resolve offline:
// com.android.tools.lint:lint-gradle:31.12.0 is not in the Gradle cache) and
// mobile-native-build.yml only runs `:app:assembleDebug`, so nothing else
// catches it. The API levels below come from the installed SDK's own database,
// $ANDROID_HOME/platforms/android-36/data/api-versions.xml
// (`setLongLived(Z) ... since=29`, `startActivityAndCollapse ... since=34`),
// which is identical in the android-35 copy.
const ANDROID_MIN_SDK = 24;

const ABOVE_MIN_SDK_CALLS = [
  { symbol: 'setLongLived', minApi: 29 },
  { symbol: 'startActivityAndCollapse', minApi: 34 },
] as const;

const KOTLIN_PACKAGE_DIR = fileURLToPath(
  new URL(
    '../../modules/kilo-launcher-surfaces/android/src/main/java/com/kilocode/kilaunchersurfaces',
    import.meta.url
  )
);

const API_GUARD = /Build\.VERSION\.SDK_INT\s*>=\s*(\d+)/;

type SourceLine = { number: number; text: string };

/** A trimmed Kotlin comment line: line, block-body or block-open. */
function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

/** Code lines only, each with its 1-based number in the file. */
function codeLines(source: string): SourceLine[] {
  return source
    .split('\n')
    .map((text, index) => ({ number: index + 1, text }))
    .filter(line => !isCommentLine(line.text));
}

/** The `fun ` line enclosing a call, or -1 when none precedes it. */
function enclosingFunctionIndex(lines: SourceLine[], callIndex: number): number {
  return lines.findLastIndex((line, index) => index < callIndex && line.text.includes('fun '));
}

/** The level of a `Build.VERSION.SDK_INT >= N` guard, or undefined. */
function guardLevel(text: string): number | undefined {
  const level = API_GUARD.exec(text)?.at(1);
  return level === undefined ? undefined : Number(level);
}

/** A Kotlin function body: the text between its opening and matching braces. */
function functionBody(source: string, name: string): string {
  const signature = new RegExp(String.raw`fun\s+${name}\s*\(`).exec(source);
  if (signature === null) {
    return '';
  }
  const open = source.indexOf('{', signature.index);
  if (open === -1) {
    return '';
  }
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open + 1, index);
      }
    }
  }
  return '';
}

describe('Android launcher-surfaces API-level contract', () => {
  const kotlinFiles = readdirSync(KOTLIN_PACKAGE_DIR).filter(name => name.endsWith('.kt'));

  it('scans every Kotlin file in the launcher-surfaces package', () => {
    // A new file added to the package must not escape the scan below.
    expect(kotlinFiles).toContain('KiloLauncherSurfacesModule.kt');
    expect(kotlinFiles).toContain('QuickSettingsTileService.kt');
    expect(kotlinFiles).toContain('LauncherSurfacesStore.kt');
  });

  it.each(ABOVE_MIN_SDK_CALLS)(
    'guards $symbol (API $minApi) with Build.VERSION.SDK_INT in its function',
    ({ symbol, minApi }) => {
      const unguarded: string[] = [];
      for (const file of kotlinFiles) {
        const lines = codeLines(readFileSync(join(KOTLIN_PACKAGE_DIR, file), 'utf8'));
        const calls = lines
          .map((line, index) => ({ line, index }))
          .filter(({ line }) => line.text.includes(symbol));
        for (const { line, index } of calls) {
          const functionIndex = enclosingFunctionIndex(lines, index);
          const guarded =
            functionIndex !== -1 &&
            lines
              .slice(functionIndex + 1, index)
              .some(candidate => (guardLevel(candidate.text) ?? 0) >= minApi);
          if (!guarded) {
            unguarded.push(`${file}:${line.number} ${symbol}`);
          }
        }
      }
      expect(unguarded, `${symbol} is API ${minApi}, above minSdk ${ANDROID_MIN_SDK}`).toEqual([]);
    }
  );
});

describe('Android launcher-surfaces tile-placement contract', () => {
  const source = readFileSync(join(KOTLIN_PACKAGE_DIR, 'QuickSettingsTileService.kt'), 'utf8');

  // A tile placed while the app is not listening renders from the service's
  // manifest metadata — the fallback label plus `STATE_UNAVAILABLE` — and the
  // panel that added it does not call onStartListening again, so the tile read
  // the fallback until the next publish (e3/e12, 2026-09-16). The service is
  // bound for the placed tile, so onTileAdded must publish the cached payload.
  it('applies the cached payload when the tile is placed', () => {
    expect(functionBody(source, 'onTileAdded')).toContain('applyCachedSurfaces()');
  });

  it('keeps applying the cached payload while the tile listens', () => {
    expect(functionBody(source, 'onStartListening')).toContain('applyCachedSurfaces()');
  });

  it('writes the tile label and state in one shared routine', () => {
    // Both callbacks must reach the same label decision; a second copy of the
    // label/state write is how the two paths drifted apart in the first place.
    expect(source.match(/tile\.updateTile\(\)/g)).toHaveLength(1);
  });
});

/** The inner text of the first brace block following a marker. */
function braceBlockAfter(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start === -1) {
    return '';
  }
  const open = source.indexOf('{', start + marker.length);
  if (open === -1) {
    return '';
  }
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open + 1, index);
      }
    }
  }
  return '';
}

describe('Android launcher-surfaces cache work-avoidance contract', () => {
  const source = readFileSync(join(KOTLIN_PACKAGE_DIR, 'KiloLauncherSurfacesModule.kt'), 'utf8');

  it('compares both tile actions against the cached payload', () => {
    const body = functionBody(source, 'cacheSurfaces');
    const readIndex = body.indexOf('val cached = LauncherSurfacesStore.read(context)');
    expect(readIndex).toBeGreaterThan(-1);

    const condition = body.slice(readIndex, body.indexOf('if (tileChanged)'));
    expect(condition).toContain('cached == null');
    expect(condition).toContain('cached.newAgent != surfaces.newAgent');
    expect(condition).toContain('cached.needsInput != surfaces.needsInput');
    expect(condition).not.toContain('openLastSession');
    expect(condition).not.toContain('tileAction');
  });

  it('commits and refreshes the tile only when tile actions change', () => {
    const body = functionBody(source, 'cacheSurfaces');
    const guardIndex = body.indexOf('if (tileChanged)');
    expect(guardIndex).toBeGreaterThan(-1);
    const guardBlock = braceBlockAfter(body, 'if (tileChanged)');

    // Exactly one commit and one tile refresh per call, both guarded.
    expect(body.match(/\.commit\(\)/g)).toHaveLength(1);
    expect(body.match(/requestTileRefresh\(\)/g)).toHaveLength(1);
    expect(guardBlock).toContain('editor.commit()');
    expect(guardBlock).toContain('requestTileRefresh()');
    expect(body.slice(0, guardIndex)).not.toContain('commit()');
    expect(body.slice(0, guardIndex)).not.toContain('requestTileRefresh()');

    // Shortcut repinning always runs, including shortcut-only updates.
    expect(guardBlock).not.toContain('pinDynamicShortcuts(surfaces)');
    expect(body.slice(0, guardIndex)).not.toContain('pinDynamicShortcuts(surfaces)');
    const guardClose = body.indexOf(guardBlock, guardIndex) + guardBlock.length;
    const afterGuard = body.slice(guardClose + 1);
    expect(afterGuard).toContain('pinDynamicShortcuts(surfaces)');
    expect(body.match(/pinDynamicShortcuts\(surfaces\)/g)).toHaveLength(1);
  });

  it('rejects a missing New agent action before reading the cache', () => {
    const body = functionBody(source, 'cacheSurfaces');
    const requireIndex = body.indexOf('requireNotNull(');
    const readIndex = body.indexOf('LauncherSurfacesStore.read(context)');
    const prefsIndex = body.indexOf('LauncherSurfacesStore.prefs(context)');
    expect(requireIndex).toBeGreaterThan(-1);
    expect(requireIndex).toBeLessThan(readIndex);
    expect(requireIndex).toBeLessThan(prefsIndex);
  });
});
