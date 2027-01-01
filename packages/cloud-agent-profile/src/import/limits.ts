import { MAX_IMPORT_ENCODED_LENGTH } from '@kilocode/app-shared/agent-profile';

export { MAX_IMPORT_ENCODED_LENGTH };

/**
 * One transport budget for the import request. The client sends the ZIP
 * base64-encoded inside the tRPC body, so the encoded body is the outer bound:
 * base64 inflates the archive by ~4/3 and the tRPC envelope adds headroom.
 * The server enforces the encoded-length limit before decoding (chunk 3); this
 * module derives the compressed-archive cap the decoder itself enforces.
 */
export const MAX_IMPORT_REQUEST_BODY_BYTES = MAX_IMPORT_ENCODED_LENGTH;

const IMPORT_REQUEST_ENVELOPE_HEADROOM_BYTES = 256 * 1024;

/** base64 expands ~4/3, so floor(budget * 3/4) bounds the decoded archive. */
export const MAX_IMPORT_ZIP_BYTES =
  Math.floor((MAX_IMPORT_REQUEST_BODY_BYTES * 3) / 4) - IMPORT_REQUEST_ENVELOPE_HEADROOM_BYTES;

/** Total members allowed in one archive, counted before any junk or type filtering. */
export const MAX_IMPORT_ARCHIVE_ENTRIES = 1000;

/**
 * Expanded size allowed for a single archive entry, measured as the bytes the
 * decoder will allocate (the compressed size of a stored member, the
 * uncompressed size otherwise). Over-limit entries are reported as an
 * `entry-too-large` error issue and omitted from decoded entries.
 */
export const MAX_IMPORT_ENTRY_EXPANDED_BYTES = 1024 * 1024;

/** Aggregate expanded size allowed for one archive; crossing it aborts the decode. */
export const MAX_IMPORT_ARCHIVE_EXPANDED_BYTES = 32 * 1024 * 1024;

/**
 * Object/array nesting allowed in an imported `kilo.json`/`kilo.jsonc`. The
 * JSONC parser recurses once per level, so a config deeper than the engine's
 * call stack aborts the whole import with an exception instead of an issue; the
 * per-entry expansion limit is large enough to carry hundreds of thousands of
 * levels. Real configs nest a handful of levels, and this mirrors the
 * client-JSON walks in `@kilocode/auto-routing-contracts`.
 */
export const MAX_IMPORT_CONFIG_NESTING_DEPTH = 64;

/**
 * Nesting allowed in markdown frontmatter maps. The YAML-subset parser
 * recurses once per nested map, so this bound turns an over-nested document
 * into a structured parse error instead of a stack overflow.
 */
export const MAX_IMPORT_FRONTMATTER_NESTING_DEPTH = 16;

/**
 * Bounds for the advisory import preview diff: recursion depth, total field
 * changes emitted per item, and the maximum length of one dotted field path.
 * Keeps heavily nested or wide imported definitions from amplifying into huge
 * responses or expensive equality walks.
 */
export const MAX_IMPORT_DIFF_DEPTH = 32;
export const MAX_IMPORT_DIFF_CHANGES = 200;
export const MAX_IMPORT_DIFF_PATH_LENGTH = 256;

/**
 * Individual duplicate-property issues reported for one imported config.
 * Beyond this cap the remaining duplicates are summarized in one issue, so a
 * bounded config cannot amplify into tens of thousands of issues.
 */
export const MAX_IMPORT_CONFIG_DUPLICATE_ISSUES = 200;

/**
 * Maximum agent or command entries read from one imported config, per
 * definition family (`agent` + `agents`, `command` + `commands`). Entries over
 * the cap are not validated, and one issue summarizes how many were omitted.
 */
export const MAX_IMPORT_CONFIG_SECTION_ENTRIES = 200;

/**
 * Per-glob bounds for `kilo.json` instruction globs. A glob over either bound
 * produces an `instruction-glob-limit` issue and is skipped, and a config with
 * more globs than {@link MAX_IMPORT_INSTRUCTION_GLOBS} keeps the first ones
 * with an `instruction-globs-exceeded` issue.
 */
export const MAX_IMPORT_INSTRUCTION_GLOBS = 32;
export const MAX_IMPORT_INSTRUCTION_GLOB_LENGTH = 256;
export const MAX_IMPORT_INSTRUCTION_GLOB_WILDCARDS = 16;

/**
 * Upper bound for `sum(glob token counts) x sum(candidate .md path lengths)`
 * during one import. Over it the instruction globs are skipped with an
 * `instruction-globs-exceeded` issue.
 */
export const MAX_IMPORT_INSTRUCTION_GLOB_WORK = 16 * 1024 * 1024;

export function isImportEncodedWithinLimit(encoded: string): boolean {
  return encoded.length <= MAX_IMPORT_ENCODED_LENGTH;
}

export function isImportArchiveWithinLimit(zipBytes: { byteLength: number }): boolean {
  return zipBytes.byteLength <= MAX_IMPORT_ZIP_BYTES;
}
