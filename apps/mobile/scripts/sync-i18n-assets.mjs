import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  syncI18nCatalogAssets();
}
