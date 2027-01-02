import * as z from 'zod';

import { extensionForMime } from '@/components/agents/tool-card-image-cache';
import { truncateFilenameUtf8, truncateUtf8, utf8ByteLength } from '@/lib/utf8-utils';

import ARTIFACT_MIRROR_CONTRACT from '../../../plugins/artifact-mirror-contract.json';

/**
 * The mirror's index.
 *
 * `manifest.json` is the only place a file's *display* name exists: on disk the
 * bytes are `sessions/<sessionId>/<fileId>`, both opaque ids. That is what
 * keeps an agent-supplied name from escaping its session folder, and it means a
 * session rename never moves a byte.
 */

/** Bumped when the manifest shape changes; an unknown version reads as absent. */
export const ARTIFACT_MIRROR_MANIFEST_VERSION = ARTIFACT_MIRROR_CONTRACT.manifestVersion;

const MANIFEST_KEYS = ARTIFACT_MIRROR_CONTRACT.manifestKeys;

/** A display name may not exceed this many UTF-8 bytes. */
const MAX_ARTIFACT_DISPLAY_NAME_BYTES = 200;

/** Stem used when an artifact has no usable name at all. */
const DISPLAY_NAME_FALLBACK_STEM = 'artifact';

/** Extension used when the MIME type yields no usable extension. */
const DISPLAY_NAME_FALLBACK_EXTENSION = 'bin';

/** Folder label used when neither a session's title nor its id yields a name. */
const SESSION_NAME_FALLBACK = 'Session';

// Control characters: C0 controls (0x00-0x1F), DEL (0x7F), and C1 controls
// (0x80-0x9F). These are unnameable, as are the Unicode bidi formatting
// characters, which a file browser would otherwise use to reorder the painted
// label: ARABIC LETTER MARK (0x061C), LEFT-TO-RIGHT MARK (0x200E), RIGHT-TO-LEFT
// MARK (0x200F), LEFT-TO-RIGHT EMBEDDING through RIGHT-TO-LEFT OVERRIDE
// (0x202A-0x202E), and LEFT-TO-RIGHT ISOLATE through POP DIRECTIONAL ISOLATE
// (0x2066-0x2069). SOFT HYPHEN (0x00AD) and ZERO WIDTH SPACE (0x200B) are
// unnameable too, because they paint nothing in a file browser and would only
// pad the label. The joiners (0x200C, 0x200D) stay, because they shape the
// letters of a name that is actually written in an RTL script. Written in
// decimal because oxfmt normalizes hex literals to lowercase, which
// `unicorn/number-literal-case` rejects.
const C0_CONTROL_CODE_POINT_MAX = 31;
const DELETE_CODE_POINT = 127;
const C1_CONTROL_CODE_POINT_MIN = 128;
const C1_CONTROL_CODE_POINT_MAX = 159;
const SOFT_HYPHEN_CODE_POINT = 173;
const ARABIC_LETTER_MARK_CODE_POINT = 1564;
const ZERO_WIDTH_SPACE_CODE_POINT = 8203;
const LEFT_TO_RIGHT_MARK_CODE_POINT = 8206;
const RIGHT_TO_LEFT_MARK_CODE_POINT = 8207;
const BIDI_EMBEDDING_CODE_POINT_MIN = 8234;
const BIDI_EMBEDDING_CODE_POINT_MAX = 8238;
const BIDI_ISOLATE_CODE_POINT_MIN = 8294;
const BIDI_ISOLATE_CODE_POINT_MAX = 8297;

export type ArtifactMirrorFile = {
  id: string;
  name: string;
  mime: string;
  size: number;
};

export type ArtifactMirrorSession = {
  id: string;
  // A display label, not the raw session title: the mirror writes
  // `safeArtifactSessionName`'s output here, which is what the iOS File
  // Provider and Android DocumentsProvider read back.
  title: string;
  updatedAt: string;
  files: ArtifactMirrorFile[];
};

export type ArtifactMirrorManifest = {
  version: typeof ARTIFACT_MIRROR_MANIFEST_VERSION;
  updatedAt: string;
  sessions: ArtifactMirrorSession[];
};

function contractSchema<T>(schema: z.ZodTypeAny): z.ZodType<T> {
  // Computed keys from the shared contract widen to an index signature in
  // TypeScript; zod still validates each field at runtime.
  return schema as z.ZodType<T>;
}

const artifactMirrorFileSchema = contractSchema<ArtifactMirrorFile>(
  z.object({
    [MANIFEST_KEYS.id]: z.string(),
    [MANIFEST_KEYS.name]: z.string(),
    [MANIFEST_KEYS.mime]: z.string(),
    [MANIFEST_KEYS.size]: z.number(),
  })
);

const artifactMirrorSessionSchema = contractSchema<ArtifactMirrorSession>(
  z.object({
    [MANIFEST_KEYS.id]: z.string(),
    [MANIFEST_KEYS.title]: z.string(),
    [MANIFEST_KEYS.updatedAt]: z.string(),
    [MANIFEST_KEYS.files]: z.array(artifactMirrorFileSchema),
  })
);

const artifactMirrorManifestSchema = contractSchema<ArtifactMirrorManifest>(
  z.object({
    [MANIFEST_KEYS.version]: z.literal(ARTIFACT_MIRROR_MANIFEST_VERSION),
    [MANIFEST_KEYS.updatedAt]: z.string(),
    [MANIFEST_KEYS.sessions]: z.array(artifactMirrorSessionSchema),
  })
);

/**
 * Parse an on-disk manifest. An absent, unparseable, or invalid index reads as
 * absent: the mirror is derived data, so a bad index must never throw.
 */
export function parseArtifactMirrorManifest(raw: string | null): ArtifactMirrorManifest | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed = artifactMirrorManifestSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Serialize an index with a fixed key order, so an unchanged snapshot is
 * byte-identical and the mirror can skip rewriting `manifest.json`.
 */
export function serializeArtifactMirrorManifest(manifest: ArtifactMirrorManifest): string {
  return JSON.stringify({
    [MANIFEST_KEYS.version]: manifest.version,
    [MANIFEST_KEYS.updatedAt]: manifest.updatedAt,
    [MANIFEST_KEYS.sessions]: manifest.sessions.map(session => ({
      [MANIFEST_KEYS.id]: session.id,
      [MANIFEST_KEYS.title]: session.title,
      [MANIFEST_KEYS.updatedAt]: session.updatedAt,
      [MANIFEST_KEYS.files]: session.files.map(file => ({
        [MANIFEST_KEYS.id]: file.id,
        [MANIFEST_KEYS.name]: file.name,
        [MANIFEST_KEYS.mime]: file.mime,
        [MANIFEST_KEYS.size]: file.size,
      })),
    })),
  });
}

/**
 * Whether two indexes have the same serialized content, ignoring their
 * top-level `updatedAt` and any properties the serializer does not write.
 * Comparing structurally avoids serializing both manifests just to compare
 * them.
 */
export function hasSameArtifactMirrorContent(
  a: ArtifactMirrorManifest,
  b: ArtifactMirrorManifest
): boolean {
  if (a.version !== b.version || a.sessions.length !== b.sessions.length) {
    return false;
  }
  for (const [sessionIndex, aSession] of a.sessions.entries()) {
    const bSession = b.sessions[sessionIndex];
    if (
      bSession === undefined ||
      aSession.id !== bSession.id ||
      aSession.title !== bSession.title ||
      aSession.updatedAt !== bSession.updatedAt ||
      aSession.files.length !== bSession.files.length
    ) {
      return false;
    }
    for (const [fileIndex, aFile] of aSession.files.entries()) {
      const bFile = bSession.files[fileIndex];
      if (
        bFile === undefined ||
        aFile.id !== bFile.id ||
        aFile.name !== bFile.name ||
        aFile.mime !== bFile.mime ||
        aFile.size !== bFile.size
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Turn an agent-supplied name into a display name a file browser can show.
 *
 * Only the manifest ever holds this string (the on-disk name is the opaque file
 * id), but it still must not carry a path, a control character, or a Unicode
 * bidi formatting character, which a browser would otherwise use to reorder the
 * painted label, nor an unbounded run of bytes. The extension is kept when the
 * name has to be truncated, so the browser can still map the file to an app.
 */
export function safeArtifactDisplayName({
  id,
  name,
  mime,
}: {
  id: string;
  name: string;
  mime: string;
}): string {
  const fromName = sanitizeArtifactName(name);
  if (fromName.length > 0) {
    return fromName;
  }
  const fromId = sanitizeArtifactName(`${id}.${extensionForMime(mime)}`);
  if (fromId.length > 0) {
    return fromId;
  }
  const extension = sanitizeArtifactName(extensionForMime(mime));
  return extension.length > 0
    ? `${DISPLAY_NAME_FALLBACK_STEM}.${extension}`
    : `${DISPLAY_NAME_FALLBACK_STEM}.${DISPLAY_NAME_FALLBACK_EXTENSION}`;
}

/**
 * The label a session folder shows in a file browser.
 *
 * A session title is free text from the database: nullable, unbounded, and able
 * to carry a path separator. Both `NSFileProviderItem.filename` (iOS) and
 * DocumentsProvider's `DISPLAY_NAME` (Android) require one non-empty path
 * component, so the title is sanitized exactly like an artifact name and falls
 * back to `Session <id>` when nothing survives, so both browsers show the same
 * folder.
 */
export function safeArtifactSessionName({
  id,
  title,
}: {
  id: string;
  title: string | null;
}): string {
  const fromTitle = sanitizeArtifactName(title ?? '');
  if (fromTitle.length > 0) {
    return fromTitle;
  }
  const safeId = sanitizeArtifactName(id);
  return boundArtifactDisplayName(safeId.length > 0 ? `Session ${safeId}` : SESSION_NAME_FALLBACK);
}

/**
 * Make every display name unique within one session.
 *
 * Two artifacts can share an agent-supplied filename, and the file browser
 * paints `name` verbatim, so duplicates appear as indistinguishable rows in
 * the session folder. The first occurrence keeps its name; a later duplicate
 * gets a short ` (n)` suffix before the extension, with the stem truncated so
 * the suffix and the extension both stay inside the byte bound. The input is
 * never mutated.
 */
export function uniqueArtifactDisplayNames(files: ArtifactMirrorFile[]): ArtifactMirrorFile[] {
  const used = new Set<string>();
  return files.map(file => {
    const name = uniqueArtifactDisplayName(file, used);
    used.add(name);
    return name === file.name ? file : { ...file, name };
  });
}

/**
 * A display name that is not in `used` yet. A collision takes a counter suffix
 * before its extension; the suffix is guaranteed to survive truncation because
 * the stem is bounded against the same byte budget, and the extension is capped
 * so the counter never runs out of room. One candidate per taken name is tried,
 * so a free one always exists.
 */
function uniqueArtifactDisplayName(file: ArtifactMirrorFile, used: ReadonlySet<string>): string {
  if (!used.has(file.name)) {
    return file.name;
  }
  const { stem, extension } = splitArtifactExtension(file.name);
  const boundedExtension = truncateUtf8(extension, MAX_ARTIFACT_DISPLAY_NAME_BYTES / 2);
  for (let index = 2; index <= used.size + 2; index += 1) {
    const suffix = ` (${index})`;
    const stemBudget =
      MAX_ARTIFACT_DISPLAY_NAME_BYTES - utf8ByteLength(boundedExtension) - utf8ByteLength(suffix);
    const candidate = `${truncateUtf8(stem, stemBudget)}${suffix}${boundedExtension}`;
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  return safeArtifactDisplayName({ id: file.id, name: '', mime: file.mime });
}

type ArtifactDisplayNameParts = {
  extension: string;
  stem: string;
};

/** Split a sanitized display name into its stem and extension (with the dot). */
function splitArtifactExtension(name: string): ArtifactDisplayNameParts {
  const extensionStart = name.lastIndexOf('.');
  if (extensionStart > 0 && extensionStart < name.length - 1) {
    return { extension: name.slice(extensionStart), stem: name.slice(0, extensionStart) };
  }
  return { extension: '', stem: name };
}

/**
 * Drop whole sessions, oldest `updatedAt` first, until the summed file sizes
 * fit `maxBytes`. The session entries stay — only their files leave — so an
 * evicted session shows up as an empty folder instead of disappearing from the
 * browser. The input is never mutated.
 */
export function selectSessionsWithinBudget(
  sessions: ArtifactMirrorSession[],
  maxBytes: number
): ArtifactMirrorSession[] {
  let remainingBytes = sessions.reduce((total, session) => total + sessionFileBytes(session), 0);
  if (remainingBytes <= maxBytes) {
    return [...sessions];
  }

  // Hermes lacks `toSorted()`; the mapped array is fresh, so sorting it in
  // place cannot reach the caller's snapshot.
  const indexedSessions = sessions.map((session, index) => ({
    index,
    updatedAt: session.updatedAt,
  }));
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes lacks toSorted()
  const oldestFirst = indexedSessions.sort(compareOldestFirst);

  const emptiedIndexes = new Set<number>();
  for (const { index } of oldestFirst) {
    if (remainingBytes <= maxBytes) {
      break;
    }
    const session = sessions[index];
    if (session) {
      remainingBytes -= sessionFileBytes(session);
      emptiedIndexes.add(index);
    }
  }

  return sessions.map((session, index) =>
    emptiedIndexes.has(index) ? { ...session, files: [] } : session
  );
}

function sessionFileBytes(session: ArtifactMirrorSession): number {
  return session.files.reduce((total, file) => total + file.size, 0);
}

function compareOldestFirst(
  a: { index: number; updatedAt: string },
  b: { index: number; updatedAt: string }
): number {
  if (a.updatedAt < b.updatedAt) {
    return -1;
  }
  if (a.updatedAt > b.updatedAt) {
    return 1;
  }
  // Equal timestamps keep the snapshot's order, so the choice is deterministic.
  return a.index - b.index;
}

function sanitizeArtifactName(raw: string): string {
  const basename = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1);

  let withoutUnnameable = '';
  for (const character of basename) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (!isUnnameableCodePoint(codePoint)) {
      withoutUnnameable += character;
    }
  }

  const collapsed = withoutUnnameable.replaceAll(/\s+/gu, ' ').trim();
  if (collapsed.length === 0 || collapsed === '.' || collapsed === '..') {
    return '';
  }
  return boundArtifactDisplayName(collapsed);
}

function isUnnameableCodePoint(codePoint: number): boolean {
  return (
    codePoint <= C0_CONTROL_CODE_POINT_MAX ||
    codePoint === DELETE_CODE_POINT ||
    (codePoint >= C1_CONTROL_CODE_POINT_MIN && codePoint <= C1_CONTROL_CODE_POINT_MAX) ||
    codePoint === SOFT_HYPHEN_CODE_POINT ||
    codePoint === ZERO_WIDTH_SPACE_CODE_POINT ||
    codePoint === ARABIC_LETTER_MARK_CODE_POINT ||
    codePoint === LEFT_TO_RIGHT_MARK_CODE_POINT ||
    codePoint === RIGHT_TO_LEFT_MARK_CODE_POINT ||
    (codePoint >= BIDI_EMBEDDING_CODE_POINT_MIN && codePoint <= BIDI_EMBEDDING_CODE_POINT_MAX) ||
    (codePoint >= BIDI_ISOLATE_CODE_POINT_MIN && codePoint <= BIDI_ISOLATE_CODE_POINT_MAX)
  );
}

function boundArtifactDisplayName(name: string): string {
  return truncateFilenameUtf8(name, MAX_ARTIFACT_DISPLAY_NAME_BYTES);
}
