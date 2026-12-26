import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Writes minified non-English localization catalogs to
 * `assets/generated/i18n/<tag>.txt` so Metro bundles them as file assets
 * instead of compiling every catalog into the main JS bundle.
 *
 * Lives under `tools/` rather than `scripts/` because its output is gitignored
 * instead of committed, so a change to the generator itself must stay in the
 * app release change detection and release notes.
 *
 * `src/i18n/locales/*.json` stays the single source of truth. Unchanged
 * outputs are skipped, each write is atomic, and stale `.txt` files (including
 * an old `en.txt`) are pruned so the generated directory mirrors the source.
 */
export function syncI18nCatalogAssets({ appDir = DEFAULT_APP_DIR } = {}) {
  const localesDir = path.join(appDir, 'src', 'i18n', 'locales');
  const outputDir = path.join(appDir, 'assets', 'generated', 'i18n');
  mkdirSync(outputDir, { recursive: true });

  const expectedFiles = new Set();
  for (const name of readdirSync(localesDir)) {
    if (!name.endsWith('.json')) continue;
    const tag = name.slice(0, -'.json'.length);
    if (tag === 'en') continue;

    const outputName = `${tag}.txt`;
    expectedFiles.add(outputName);
    const sourcePath = path.join(localesDir, name);
    const outputPath = path.join(outputDir, outputName);
    const sourceStat = statSync(sourcePath);

    try {
      const outputStat = statSync(outputPath);
      if (outputStat.size > 0 && outputStat.mtimeMs >= sourceStat.mtimeMs) continue;
    } catch {
      // Missing output: generate below.
    }

    const minified = JSON.stringify(JSON.parse(readFileSync(sourcePath, 'utf8')));
    const tempPath = `${outputPath}.${process.pid}.tmp`;
    writeFileSync(tempPath, minified);
    renameSync(tempPath, outputPath);
  }

  for (const name of readdirSync(outputDir)) {
    if (!name.endsWith('.txt')) continue;
    if (!expectedFiles.has(name)) {
      unlinkSync(path.join(outputDir, name));
    }
  }
}

/**
 * Keeps generated catalog assets fresh while Metro is running. Editing a
 * locale JSON triggers a debounced resync, and the rewritten `.txt` file makes
 * Metro rebuild the bundle with the new copy instead of serving stale bytes
 * until a restart. Returns a function that closes the watcher.
 */
export function watchI18nCatalogAssets({ appDir = DEFAULT_APP_DIR } = {}) {
  const localesDir = path.join(appDir, 'src', 'i18n', 'locales');
  let timer;
  let watcher;

  try {
    watcher = watch(localesDir, (_eventType, filename) => {
      const name = Buffer.isBuffer(filename) ? filename.toString() : filename;
      if (name && !name.endsWith('.json')) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        try {
          syncI18nCatalogAssets({ appDir });
        } catch (error) {
          // An editor's non-atomic save can be caught mid-write; the next event
          // resyncs it, and a sync failure must never take down the dev server.
          console.warn(`i18n catalog asset sync failed: ${error.message}`);
        }
      }, 50);
      timer.unref();
    });

    watcher.on('error', error => {
      console.warn(`i18n catalog asset watcher error: ${error.message}`);
    });
    watcher.unref();
  } catch (error) {
    // The initial sync already generated the assets. A missing or unwatchable
    // locale directory (or inotify exhaustion) must not abort Metro startup.
    console.warn(`i18n catalog asset watcher unavailable: ${error.message}`);
    return () => {};
  }

  return () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    watcher.close();
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  syncI18nCatalogAssets();
}
