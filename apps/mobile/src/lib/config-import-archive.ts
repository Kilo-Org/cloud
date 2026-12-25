/**
 * Build the config archive the profile import procedures take.
 *
 * The server decodes a base64 ZIP (`agent-profiles-router.ts`'s
 * `previewConfigImport`/`applyConfigImport`), so a config the reader pastes as
 * text travels inside one. The archive is written with `fflate`, the library
 * the server decodes with, so both sides agree on the format without a
 * hand-rolled encoder here.
 */

import { strToU8, zipSync } from 'fflate';

import { encodeBase64 } from '@/lib/base64';

/** The config file name the server treats as a config root (`import/archive.ts`). */
export const CONFIG_ARCHIVE_FILE_NAME = 'kilo.json';

/**
 * Longest pasted config this app will package. A real `kilo.json` is a few
 * kilobytes; the archive budget still refuses anything the server would.
 */
export const MAX_CONFIG_IMPORT_TEXT_LENGTH = 1024 * 1024;

/** Server budget: `MAX_IMPORT_ENCODED_LENGTH` in `import/limits.ts`. */
const MAX_CONFIG_IMPORT_ENCODED_LENGTH = 8 * 1024 * 1024;

/** Why a pasted config cannot be sent. */
type ConfigImportArchiveError = 'empty' | 'too-large';

export type ConfigImportArchiveResult =
  | { readonly ok: true; readonly archive: string }
  | { readonly ok: false; readonly error: ConfigImportArchiveError };

type CheckedConfigImportText =
  | { readonly ok: true; readonly trimmed: string }
  | { readonly ok: false; readonly error: ConfigImportArchiveError };

function checkConfigImportText(text: string): CheckedConfigImportText {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'empty' };
  }
  if (trimmed.length > MAX_CONFIG_IMPORT_TEXT_LENGTH) {
    return { ok: false, error: 'too-large' };
  }
  return { ok: true, trimmed };
}

function packageConfigImportText(trimmed: string): ConfigImportArchiveResult {
  const archive = encodeBase64(
    zipSync({ [CONFIG_ARCHIVE_FILE_NAME]: strToU8(trimmed) }, { level: 0 })
  );
  if (archive.length > MAX_CONFIG_IMPORT_ENCODED_LENGTH) {
    return { ok: false, error: 'too-large' };
  }
  return { ok: true, archive };
}

/**
 * Package pasted config text as the base64 archive the import procedures take.
 * The pasted `kilo.json` becomes the archive's only member, which is the shape
 * the web uploader produces for a config directory holding one file.
 */
export function configImportArchiveFromText(text: string): ConfigImportArchiveResult {
  const checked = checkConfigImportText(text);
  if (!checked.ok) {
    return checked;
  }
  return packageConfigImportText(checked.trimmed);
}

/**
 * Same packaging as `configImportArchiveFromText`, but yields a macrotask
 * before compressing and encoding up to a megabyte of pasted config. The yield
 * lets the caller paint its busy state before the packaging work occupies the
 * JS thread.
 */
export async function configImportArchiveFromTextAsync(
  text: string
): Promise<ConfigImportArchiveResult> {
  const checked = checkConfigImportText(text);
  if (!checked.ok) {
    return checked;
  }
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
  return packageConfigImportText(checked.trimmed);
}
