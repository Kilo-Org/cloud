/* eslint-disable max-lines -- one cohesive suite for the browse contract: the Swift schema/layout extraction, the mirror fixture it reads back, and the list/open/empty assertions are one harness */
// eslint-disable-next-line import/no-nodejs-modules -- simulator substitute, runs in node, never bundled into the app
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- simulator substitute, runs in node, never bundled into the app
import { tmpdir } from 'node:os';
// eslint-disable-next-line import/no-nodejs-modules -- simulator substitute, runs in node, never bundled into the app
import { join, sep } from 'node:path';
// eslint-disable-next-line import/no-nodejs-modules -- simulator substitute, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  ARTIFACT_MIRROR_MANIFEST_FILE_NAME,
  ARTIFACT_MIRROR_SESSIONS_DIR_NAME,
} from '@/lib/artifacts/artifact-mirror';
import {
  ARTIFACT_MIRROR_MANIFEST_VERSION,
  type ArtifactMirrorManifest,
  type ArtifactMirrorSession,
  safeArtifactDisplayName,
  safeArtifactSessionName,
  serializeArtifactMirrorManifest,
} from '@/lib/artifacts/artifact-mirror-manifest';
import {
  ARTIFACT_APP_GROUP_ID,
  ARTIFACT_MIRROR_DIR_NAME,
} from '@/lib/artifacts/artifact-mirror-paths';

// Browse proof for the iOS Files app location, at the boundary the two
// processes share: the app writes an app-group mirror and registers the
// `com.apple.fileprovider-nonui` domain; the Files app asks the extension, which
// reads that container and hands back items.
//
// The extension is Swift and needs Xcode and a simulator, which no host in this
// workflow has, so this suite drives the same walkthrough from the other side of
// the boundary: it runs the real mirror writer, then reads the bytes back the
// way the extension does — with the manifest schema, the layout constants and
// the item identifier grammar taken from `targets/ArtifactsFileProvider/
// ArtifactsFileProviderExtension.swift`, never copied here. A rename on either
// side of the boundary, in either language, fails this suite instead of a
// device walkthrough.
//
// Covered: the list step (a folder per agent session), the open step (the
// artifact's bytes behind an item), and the states a browse can meet — a
// location the app has not mirrored into yet, a session with no artifacts, and
// an agent-supplied title or name that cannot be a filename as written.

vi.mock('expo-file-system', () => ({
  Directory: vi.fn(),
  File: vi.fn(),
  Paths: {},
}));

// This suite writes the app-group container itself, so nothing here calls the
// mirror root. `artifact-mirror-paths.ts` still reads `Platform.OS` at import
// time, and the extension only exists on iOS.
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));

// `artifact-mirror-manifest.ts` reaches `extensionForMime` through the tool-card
// image cache, which imports the share sheet.
vi.mock('expo-sharing', () => ({
  isAvailableAsync: vi.fn(),
  shareAsync: vi.fn(),
}));

const TARGET_NAME = 'ArtifactsFileProvider';

function readMobileFile(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../${relativePath}`, import.meta.url)), 'utf8');
}

const extensionSource = readMobileFile(`targets/${TARGET_NAME}/${TARGET_NAME}Extension.swift`);
const coreSource = readMobileFile(`targets/${TARGET_NAME}/ArtifactMirrorCore.swift`);
const contractSource = readMobileFile(`targets/${TARGET_NAME}/ArtifactMirrorContract.swift`);
const swiftSource = `${extensionSource}\n${coreSource}\n${contractSource}`;
const iosAppContract: { appGroupIdentifier: string } = JSON.parse(
  readMobileFile('plugins/ios-app-contract.json')
);

/** One `static let <name> = "<value>"` from the extension source. */
function swiftStringConstant(name: string): string {
  const value = new RegExp(String.raw`static let ${name} = "([^"]+)"`, 'u').exec(swiftSource)?.[1];
  if (!value) {
    throw new Error(`${TARGET_NAME}Extension.swift declares no static let ${name}`);
  }
  return value;
}

/** One `static let <name> = <digits>` from the extension source. */
function swiftNumberConstant(name: string): number {
  const value = new RegExp(String.raw`static let ${name} = (\d+)`, 'u').exec(swiftSource)?.[1];
  if (!value) {
    throw new Error(`${TARGET_NAME}Extension.swift declares no static let ${name}`);
  }
  return Number(value);
}

/**
 * The body one Swift `... {` header opens, matched by brace depth so a struct
 * nested inside another (`File` inside `Session` inside `ArtifactManifest`) or
 * a closure inside a function ends at its own closing brace.
 */
function swiftBlockBody(header: string): string {
  const start = swiftSource.indexOf(header);
  if (start === -1) {
    throw new Error(`${TARGET_NAME}Extension.swift declares no "${header}"`);
  }
  let depth = 0;
  for (let index = start + header.length - 1; index < swiftSource.length; index += 1) {
    const character = swiftSource[index];
    if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        return swiftSource.slice(start + header.length, index);
      }
    }
  }
  throw new Error(`unterminated ${header}`);
}

/** The `struct <name>: Decodable { ... }` body. */
function swiftStructBody(name: string): string {
  return swiftBlockBody(`struct ${name}: Decodable {`);
}

/** Drop every nested `struct ...: Decodable { ... }` from a struct body. */
function withoutNestedStructs(body: string): string {
  let remaining = body;
  for (;;) {
    const nested = remaining.indexOf('struct ');
    if (nested === -1) {
      return remaining;
    }
    const open = remaining.indexOf('{', nested);
    let depth = 0;
    let close = remaining.length - 1;
    for (let index = open; index < remaining.length; index += 1) {
      if (remaining[index] === '{') {
        depth += 1;
      } else if (remaining[index] === '}') {
        depth -= 1;
        if (depth === 0) {
          close = index;
          break;
        }
      }
    }
    remaining = `${remaining.slice(0, nested)}${remaining.slice(close + 1)}`;
  }
}

/** The `let <field>: <SwiftType>` pairs a Swift `Decodable` struct requires. */
function swiftStructFields(name: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const match of withoutNestedStructs(swiftStructBody(name)).matchAll(
    /let (\w+): ([^\n]+)/gu
  )) {
    const [, field, swiftType] = match;
    if (field && swiftType) {
      fields.set(field, swiftType.trim());
    }
  }
  if (fields.size === 0) {
    throw new Error(`ArtifactManifest.${name} declares no stored fields`);
  }
  return fields;
}

const manifestStructs = new Map(
  ['File', 'Session', 'ArtifactManifest'].map(name => [name, swiftStructFields(name)])
);

/** What the extension reads, and the identifier grammar it parses back. */
const swiftContract = {
  appGroupIdentifier: iosAppContract.appGroupIdentifier,
  directoryName: swiftStringConstant('directoryName'),
  filePrefix: swiftStringConstant('filePrefix'),
  manifestFileName: swiftStringConstant('manifestFileName'),
  sessionPrefix: swiftStringConstant('sessionPrefix'),
  sessionsDirectoryName: swiftStringConstant('sessionsDirectoryName'),
  supportedManifestVersion: swiftNumberConstant('supportedManifestVersion'),
};

/**
 * `ArtifactPath.isSafeComponent` and `ArtifactPath.isSafePath`, read clause by
 * clause out of the extension source.
 *
 * The guard is what lets a manifest id become a path at all: a session id has to
 * be one plain path component and a file id a run of them, so no id can address
 * a path above its own session folder. The clauses are read from the Swift
 * bodies rather than copied, so a guard that is deleted — or that loses a
 * clause — fails the traversal assertions below instead of leaving them unable
 * to fail.
 */
const safeComponentBody = swiftBlockBody(
  'static func isSafeComponent(_ segment: String) -> Bool {'
);
const safePathBody = swiftBlockBody(
  'static func isSafePath(sessionId: String, fileId: String) -> Bool {'
);

/** The `segment != "<value>"` clauses: the components the guard refuses. */
const refusedComponents = new Set(
  [...safeComponentBody.matchAll(/segment != "([^"]*)"/gu)].map(match =>
    swiftLiteral(match[1] ?? '')
  )
);

/** The `segment.contains("<value>")` clauses: the text it refuses anywhere. */
const refusedCharacters = [...safeComponentBody.matchAll(/segment\.contains\("([^"]*)"\)/gu)].map(
  match => swiftLiteral(match[1] ?? '')
);

/** A Swift literal's text: `\\` is one backslash and `\0` the NUL byte. */
function swiftLiteral(text: string): string {
  return text.replaceAll(String.raw`\\`, '\\').replaceAll(String.raw`\0`, String.fromCodePoint(0));
}

/** `ArtifactPath.isSafeComponent`: one non-empty, plain path component. */
function isSafeComponent(segment: string): boolean {
  return (
    segment !== '' &&
    !refusedComponents.has(segment) &&
    !refusedCharacters.some(character => segment.includes(character))
  );
}

/** `ArtifactPath.isSafePath`: one plain session id, one or more file segments. */
function isSafePath(sessionId: string, fileId: string): boolean {
  if (!isSafeComponent(sessionId)) {
    return false;
  }
  const segments = fileId.split('/');
  return segments.length > 0 && segments.every(segment => isSafeComponent(segment));
}

/**
 * `ArtifactFileName.isValid`, its unnameable-scalar set, and the deterministic
 * fallback and deduplication, read clause by clause out of the extension
 * source. A manifest name that passes is used verbatim; anything else resolves
 * to the fallback component, and duplicate names in one session are
 * disambiguated with a counter suffix, so a stale or malformed index can never
 * reach the Files app unsanitized or with two indistinguishable rows.
 */
const filenameValidatorBody = swiftBlockBody('static func isValid(_ name: String) -> Bool {');
const filenameUniqueBody = swiftBlockBody(
  'static func unique(_ name: String, taken: inout Set<String>) -> String {'
);
const unnameableScalarBody = swiftBlockBody(
  'private static func isUnnameable(_ scalar: Unicode.Scalar) -> Bool {'
);
const filenameFallback = swiftStringConstant('fallbackName');
const filenameMaxBytes = swiftNumberConstant('maxBytes');

const refusedFilenameComponents = new Set(
  [...filenameValidatorBody.matchAll(/name != "([^"]*)"/gu)].map(match =>
    swiftLiteral(match[1] ?? '')
  )
);

const refusedFilenameCharacters = [
  ...filenameValidatorBody.matchAll(/name\.unicodeScalars\.contains\("([^"]*)"\)/gu),
].map(match => swiftLiteral(match[1] ?? ''));

const rejectsUnnameableScalars = /contains\(where:\s*\{\s*Self\.isUnnameable\(\$0\)\s*\}\)/u.test(
  filenameValidatorBody
);
const rejectsWhitespaceOnly = /contains\(where:\s*\{\s*!\$0\.properties\.isWhitespace\s*\}\)/u.test(
  filenameValidatorBody
);

const unnameableScalarUpperBounds = [...unnameableScalarBody.matchAll(/value <= (\d+)/gu)].map(
  match => Number(match[1])
);

const unnameableScalarValues = new Set(
  [...unnameableScalarBody.matchAll(/value == (\d+)/gu)].map(match => Number(match[1]))
);

const unnameableScalarRanges = [
  ...unnameableScalarBody.matchAll(/\((\d+)\.\.\.(\d+)\)\.contains\(value\)/gu),
].map(match => [Number(match[1]), Number(match[2])] as const);

function isUnnameableScalar(codePoint: number): boolean {
  return (
    unnameableScalarUpperBounds.some(bound => codePoint <= bound) ||
    unnameableScalarValues.has(codePoint) ||
    unnameableScalarRanges.some(([min, max]) => codePoint >= min && codePoint <= max)
  );
}

const encoder = new TextEncoder();

/** `ArtifactFileName.isValid`: one non-empty, plain, displayable, bounded filename. */
function isValidArtifactName(name: string): boolean {
  const codePoints = Array.from(name, character => character.codePointAt(0) ?? 0);
  return (
    name !== '' &&
    !refusedFilenameComponents.has(name) &&
    !refusedFilenameCharacters.some(character => name.includes(character)) &&
    (!rejectsUnnameableScalars || !codePoints.some(codePoint => isUnnameableScalar(codePoint))) &&
    (!rejectsWhitespaceOnly ||
      codePoints.some(codePoint => !/\s/u.test(String.fromCodePoint(codePoint)))) &&
    encoder.encode(name).byteLength <= filenameMaxBytes
  );
}

/** `ArtifactFileName.resolve`: the manifest name when valid, else the fallback. */
function resolveArtifactName(name: string): string {
  return isValidArtifactName(name) ? name : filenameFallback;
}

/** Swift's `String.utf8.count > limit` truncation without splitting a character. */
function truncateUtf8Characters(name: string, limit: number): string {
  if (encoder.encode(name).byteLength <= limit) {
    return name;
  }
  let result = '';
  let used = 0;
  for (const character of name) {
    const bytes = encoder.encode(character).byteLength;
    if (used + bytes > limit) {
      break;
    }
    result += character;
    used += bytes;
  }
  return result;
}

/** `ArtifactFileName.unique`: the first name or bounded counter suffix not taken. */
function uniqueArtifactName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) {
    taken.add(name);
    return name;
  }
  const lastDot = name.lastIndexOf('.');
  const hasExtension = lastDot > 0 && lastDot < name.length - 1;
  const extensionPart = hasExtension ? name.slice(lastDot) : '';
  const stem = hasExtension ? name.slice(0, lastDot) : name;
  const boundedExtension = truncateUtf8Characters(extensionPart, Math.floor(filenameMaxBytes / 2));
  for (let index = 2; ; index += 1) {
    const suffix = ` (${index})`;
    const stemBudget = Math.max(
      0,
      filenameMaxBytes -
        encoder.encode(boundedExtension).byteLength -
        encoder.encode(suffix).byteLength
    );
    const candidate = `${truncateUtf8Characters(stem, stemBudget)}${suffix}${boundedExtension}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

type Decoded = { ok: true; value: unknown } | { ok: false; reason: string };

/** `JSON.parse` as a value the extension's decoder can reject. */
function parseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

const isDecodedObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Decode one value the way the extension's `JSONDecoder` does against its
 * `ArtifactManifest` structs: every declared field must be present with the
 * declared type, and unknown keys are ignored.
 */
function decodeSwiftValue(swiftType: string, value: unknown): Decoded {
  if (value === undefined) {
    return { ok: false, reason: 'missing' };
  }
  if (swiftType === 'String') {
    return typeof value === 'string' ? { ok: true, value } : { ok: false, reason: 'not a String' };
  }
  if (swiftType === 'Int') {
    return Number.isInteger(value) ? { ok: true, value } : { ok: false, reason: 'not an Int' };
  }
  const elementType =
    /^\[(\w+)\]$/u.exec(swiftType)?.[1] ?? (swiftType === 'ArtifactFileArray' ? 'File' : undefined);
  if (elementType) {
    if (!Array.isArray(value)) {
      return { ok: false, reason: 'not an array' };
    }
    for (const element of value) {
      const decoded = decodeSwiftStruct(elementType, element);
      if (!decoded.ok) {
        return decoded;
      }
    }
    return { ok: true, value };
  }
  return decodeSwiftStruct(swiftType, value);
}

function decodeSwiftStruct(name: string, value: unknown): Decoded {
  const fields = manifestStructs.get(name);
  if (!fields) {
    return { ok: false, reason: `the extension declares no struct ${name}` };
  }
  if (!isDecodedObject(value)) {
    return { ok: false, reason: `${name} is not an object` };
  }
  for (const [field, swiftType] of fields) {
    const decoded = decodeSwiftValue(swiftType, value[field]);
    if (!decoded.ok) {
      return { ok: false, reason: `${name}.${field} ${decoded.reason}` };
    }
  }
  return { ok: true, value };
}

type ExtensionFile = { id: string; name: string; mime: string; size: number };
type ExtensionSession = { id: string; title: string; files: ExtensionFile[] };
type ExtensionManifest = { version: number; sessions: ExtensionSession[] };

/**
 * `ArtifactMirror.manifest()`: an absent, undecodable or unknown-version index
 * reads as absent, so the location shows nothing rather than failing.
 */
function readMirrorAsExtension(raw: string | null): ExtensionManifest | null {
  if (raw === null) {
    return null;
  }
  const parsed = parseJson(raw);
  if (!parsed.ok) {
    return null;
  }
  const decoded = decodeSwiftStruct('ArtifactManifest', parsed.value);
  if (!decoded.ok) {
    return null;
  }
  const manifest = decoded.value as ExtensionManifest;
  return manifest.version === swiftContract.supportedManifestVersion ? manifest : null;
}

/** One item the Files app receives from an enumeration. */
type FilesAppItem = {
  /** `identifier.rawValue`, built with the prefixes the extension parses back. */
  identifier: string;
  /** `parentItemIdentifier.rawValue`. */
  parent: string;
  filename: string;
  isDirectory: boolean;
  contentType: string;
};

/** `NSFileProviderItemIdentifier.rootContainer`. */
const ROOT_CONTAINER = 'rootContainer';

/** `ArtifactMirror.items(in: .root)`: one folder per session. */
function enumerateRoot(manifest: ExtensionManifest): FilesAppItem[] {
  return manifest.sessions.map(session => ({
    identifier: `${swiftContract.sessionPrefix}${session.id}`,
    parent: ROOT_CONTAINER,
    // Taken as written: `ArtifactItem(session:)` uses the manifest label, which
    // is only a legal filename because the app sanitized the title.
    filename: session.title,
    isDirectory: true,
    contentType: 'folder',
  }));
}

/** `ArtifactMirror.items(in: .session)`: one item per mirrored artifact. */
function enumerateSession(manifest: ExtensionManifest, sessionId: string): FilesAppItem[] {
  const session = manifest.sessions.find(candidate => candidate.id === sessionId);
  const taken = new Set<string>();
  return (session?.files ?? []).map(file => ({
    identifier: `${swiftContract.filePrefix}${sessionId}/${file.id}`,
    parent: `${swiftContract.sessionPrefix}${sessionId}`,
    filename: uniqueArtifactName(resolveArtifactName(file.name), taken),
    isDirectory: false,
    contentType: file.mime,
  }));
}

/**
 * `ArtifactMirror.fileURL(sessionId:fileId:)`: `<app group>/<mirror>/
 * sessions/<sessionId>/<fileId>`, with a file id spanning several segments.
 *
 * The guard is part of the call: an id that is not a plain path component
 * resolves to no URL, so the extension never builds a path above the session
 * folder an item belongs to.
 */
function extensionFileURL(
  appGroupContainer: string,
  sessionId: string,
  fileId: string
): string | null {
  return isSafePath(sessionId, fileId)
    ? unguardedFileURL(appGroupContainer, sessionId, fileId)
    : null;
}

/**
 * The same layout without the guard, to show what it is defending against: the
 * escapes the assertions below reject only exist once `isSafePath` is gone.
 */
function unguardedFileURL(appGroupContainer: string, sessionId: string, fileId: string): string {
  return join(
    appGroupContainer,
    swiftContract.directoryName,
    swiftContract.sessionsDirectoryName,
    sessionId,
    ...fileId.split('/')
  );
}

/** The file id an item identifier carries, as the extension parses it back. */
function fileIdOf(item: FilesAppItem, sessionId: string): string {
  return item.identifier.slice(`${swiftContract.filePrefix}${sessionId}/`.length);
}

/** `NSFileProviderItem.filename` requires one non-empty bounded path component. */
function isSinglePathComponent(filename: string): boolean {
  return (
    isValidArtifactName(filename) &&
    !filename.includes('/') &&
    !filename.includes('\\') &&
    !filename.includes('\0')
  );
}

// One app-group container for the suite, written the way the app writes it:
// `artifacts/manifest.json` plus `artifacts/sessions/<sessionId>/<fileId>`.
const containerRoot = mkdtempSync(join(tmpdir(), 'artifacts-file-provider-'));
const mirrorRoot = join(containerRoot, ARTIFACT_MIRROR_DIR_NAME);
const sessionsRoot = join(mirrorRoot, ARTIFACT_MIRROR_SESSIONS_DIR_NAME);

afterAll(() => {
  rmSync(containerRoot, { force: true, recursive: true });
});

/** One agent session as the crawl hands it to the mirror: raw, unsanitized. */
type CrawledSession = {
  id: string;
  title: string | null;
  updatedAt: string;
  artifacts: { id: string; filename: string; mime: string; bytes: string }[];
};

const CRAWLED_SESSIONS: CrawledSession[] = [
  {
    id: 'sess_01HZ',
    title: 'Fix the login redirect',
    updatedAt: '2026-09-01T10:00:00.000Z',
    artifacts: [
      { id: 'part_a1', filename: 'summary.md', mime: 'text/markdown', bytes: '# Redirect\n' },
      { id: 'part_a2', filename: 'shot.png', mime: 'image/png', bytes: 'PNG-bytes' },
    ],
  },
  {
    // Free text from the database: a path separator and no usable basename.
    id: 'sess_02AB',
    title: '../../etc/passwd',
    updatedAt: '2026-09-02T10:00:00.000Z',
    artifacts: [
      // An agent-supplied name carrying a Windows separator.
      { id: 'att-0', filename: 'dir\\report.csv', mime: 'text/csv', bytes: 'a,b\n' },
    ],
  },
  {
    // A session folder with nothing in it is an empty folder, not an error.
    id: 'sess_03CD',
    title: null,
    updatedAt: '2026-09-03T10:00:00.000Z',
    artifacts: [],
  },
];

/**
 * The snapshot the app mirrors: labels run through the same sanitizers the crawl
 * uses, bytes written under the opaque ids. Returns the manifest it wrote.
 */
function writeMirror(sessions: CrawledSession[]): ArtifactMirrorManifest {
  const mirrorSessions: ArtifactMirrorSession[] = sessions.map(session => {
    const sessionDirectory = join(sessionsRoot, session.id);
    mkdirSync(sessionDirectory, { recursive: true });
    return {
      id: session.id,
      title: safeArtifactSessionName({ id: session.id, title: session.title }),
      updatedAt: session.updatedAt,
      files: session.artifacts.map(artifact => {
        writeFileSync(join(sessionDirectory, artifact.id), artifact.bytes);
        return {
          id: artifact.id,
          name: safeArtifactDisplayName({
            id: artifact.id,
            name: artifact.filename,
            mime: artifact.mime,
          }),
          mime: artifact.mime,
          size: new TextEncoder().encode(artifact.bytes).byteLength,
        };
      }),
    };
  });

  const manifest: ArtifactMirrorManifest = {
    version: ARTIFACT_MIRROR_MANIFEST_VERSION,
    updatedAt: '2026-09-03T11:00:00.000Z',
    sessions: mirrorSessions,
  };
  mkdirSync(mirrorRoot, { recursive: true });
  // `applyArtifactSnapshot` writes the index last, through `.part` + rename, so a
  // reader holding it never sees an index for files that are not there yet.
  writeFileSync(
    join(mirrorRoot, ARTIFACT_MIRROR_MANIFEST_FILE_NAME),
    serializeArtifactMirrorManifest(manifest)
  );
  return manifest;
}

/** Mirror the fixture and read it back the way the extension does. */
function mirroredAsExtension(): { mirrored: ArtifactMirrorManifest; manifest: ExtensionManifest } {
  const mirrored = writeMirror(CRAWLED_SESSIONS);
  const manifest = readMirrorAsExtension(
    readFileSync(join(mirrorRoot, swiftContract.manifestFileName), 'utf8')
  );
  expect(manifest).not.toBeNull();
  if (manifest === null) {
    throw new Error('the extension could not read the index the app wrote');
  }
  return { mirrored, manifest };
}

describe('artifacts File Provider browse (iOS)', () => {
  it('places the mirror where the extension looks for it', () => {
    // The agreement the location needs before anything can be listed: the
    // app-group id the mirror writes through, the folder layout and the index
    // name. Every value below comes from the extension source, so a rename in
    // `artifact-mirror*.ts` fails here.
    expect(swiftContract.appGroupIdentifier).toBe(ARTIFACT_APP_GROUP_ID);
    expect(swiftContract.directoryName).toBe(ARTIFACT_MIRROR_DIR_NAME);
    expect(swiftContract.sessionsDirectoryName).toBe(ARTIFACT_MIRROR_SESSIONS_DIR_NAME);
    expect(swiftContract.manifestFileName).toBe(ARTIFACT_MIRROR_MANIFEST_FILE_NAME);
    expect(swiftContract.supportedManifestVersion).toBe(ARTIFACT_MIRROR_MANIFEST_VERSION);
    expect(contractSource).toContain('enum ArtifactMirrorContract {');
    expect(contractSource).toContain('enum ManifestKey: String, CodingKey {');
    expect(coreSource).toContain('ArtifactMirrorContract.directoryName');
    expect(coreSource).toContain('ArtifactMirrorContract.manifestFileName');
    expect(coreSource).toContain('keyedBy: ArtifactMirrorContract.ManifestKey.self');

    // The extension can only reach the container its entitlement names: a group
    // that differs from the app's own is a location that stays empty. The
    // prebuild plugin writes the document group into Info.plist from the shared
    // contract, and the Swift reader takes it from its own bundle.
    const entitlements = readMobileFile(`targets/${TARGET_NAME}/${TARGET_NAME}.entitlements`);
    expect(entitlements).toContain(`<string>${swiftContract.appGroupIdentifier}</string>`);
    expect(coreSource).toContain('NSExtensionFileProviderDocumentGroup');
    expect(coreSource).toContain('Bundle.main.infoDictionary?["NSExtension"]');
    expect(readMobileFile('plugins/withArtifactFileProvider.js')).toContain(
      'NSExtensionFileProviderDocumentGroup: APP_GROUP_IDENTIFIER'
    );
  });

  it('accepts the index the app writes, and reads anything else as absent', () => {
    const { manifest } = mirroredAsExtension();
    expect(manifest.sessions.map(session => session.id)).toEqual(
      CRAWLED_SESSIONS.map(session => session.id)
    );

    // A reader meeting anything else shows nothing, never a broken location.
    expect(readMirrorAsExtension(null)).toBeNull();
    expect(readMirrorAsExtension('{ not json')).toBeNull();
    expect(readMirrorAsExtension(JSON.stringify({ version: 1, sessions: 'nope' }))).toBeNull();
    expect(readMirrorAsExtension(JSON.stringify({ version: 1 }))).toBeNull();

    // The version gate: a future index reads as absent, not as garbage.
    const futureVersion = JSON.parse(
      readFileSync(join(mirrorRoot, swiftContract.manifestFileName), 'utf8')
    ) as Record<string, unknown>;
    futureVersion.version = ARTIFACT_MIRROR_MANIFEST_VERSION + 1;
    expect(readMirrorAsExtension(JSON.stringify(futureVersion))).toBeNull();
  });

  it('lists one folder per session, labelled as the app sanitized it', () => {
    const { mirrored, manifest } = mirroredAsExtension();

    const items = enumerateRoot(manifest);
    expect(items).toHaveLength(CRAWLED_SESSIONS.length);
    for (const item of items) {
      // The extension takes the manifest label as the filename as written, so
      // the app's label has to survive that.
      expect(isSinglePathComponent(item.filename)).toBe(true);
      expect(item.isDirectory).toBe(true);
      expect(item.parent).toBe(ROOT_CONTAINER);
    }
    expect(items.map(item => item.filename)).toEqual(
      mirrored.sessions.map(session => session.title)
    );

    // The hostile title is not what the Files app is handed.
    const hostile = items.find(item => item.identifier.endsWith('sess_02AB'));
    expect(hostile?.filename).toBe('passwd');
  });

  it("lists each session's artifacts and opens their bytes", () => {
    const { mirrored, manifest } = mirroredAsExtension();

    for (const session of CRAWLED_SESSIONS) {
      const items = enumerateSession(manifest, session.id);
      expect(items).toHaveLength(session.artifacts.length);

      const sessionDirectory = join(mirrorRoot, swiftContract.sessionsDirectoryName, session.id);
      for (const [index, item] of items.entries()) {
        const artifact = session.artifacts[index];
        expect(artifact).toBeDefined();
        expect(isSinglePathComponent(item.filename)).toBe(true);
        expect(item.isDirectory).toBe(false);
        expect(item.parent).toBe(`${swiftContract.sessionPrefix}${session.id}`);
        // The MIME the app recorded is what `UTType(mimeType:)` sees.
        expect(item.contentType).toBe(artifact?.mime);

        // The manifest the app wrote is the name the Files app shows.
        const mirroredFile = mirrored.sessions
          .find(candidate => candidate.id === session.id)
          ?.files.at(index);
        expect(item.filename).toBe(mirroredFile?.name);

        // The open: the path the extension resolves holds the artifact's bytes.
        const resolved = extensionFileURL(containerRoot, session.id, fileIdOf(item, session.id));
        if (resolved === null) {
          throw new Error(`the extension refused to resolve ${item.identifier}`);
        }
        expect(resolved.startsWith(`${sessionDirectory}${sep}`)).toBe(true);
        expect(readFileSync(resolved, 'utf8')).toBe(artifact?.bytes);
      }
    }

    // The Windows-separator name survives as one component, like Android shows.
    expect(enumerateSession(manifest, 'sess_02AB')[0]?.filename).toBe('report.csv');
  });

  it('uses canonical manifest names verbatim and falls back safely for stale names', () => {
    expect(filenameUniqueBody).toContain('taken.insert');
    expect(filenameUniqueBody).toContain('maxBytes');

    // Canonical names written by the app pass through unchanged, including
    // spaces, punctuation, non-ASCII text, and a canonical fallback-shaped
    // name an invalid stale entry must not collide with.
    const canonicalNames = ['quarterly report (2).md', 'résumé — final.pdf', 'artifact.bin'];
    // A stale or malformed index can still carry unsafe names. Each must
    // resolve to a safe, unique component inside its session folder instead
    // of reaching the Files app as a path, a multi-component value, an
    // unpaintable/bidi-spoofed label, or a duplicate row.
    const staleNames = [
      '',
      '.',
      '..',
      String.raw`dir\report.csv`,
      // A separator fused with a combining scalar into one extended grapheme
      // cluster must still be refused; a `Character`-level check misses it.
      `../${String.fromCodePoint(0x0301)}escape.txt`,
      `dir\\${String.fromCodePoint(0x0301)}report.csv`,
      '../escape.txt',
      '/etc/passwd',
      `bad${String.fromCodePoint(0)}name`,
      'a'.repeat(201),
      `control${String.fromCodePoint(0x01)}name.txt`,
      `del${String.fromCodePoint(127)}name.txt`,
      `c1${String.fromCodePoint(0x85)}name.txt`,
      `soft${String.fromCodePoint(173)}hyphen.txt`,
      `zero${String.fromCodePoint(8203)}width.txt`,
      `bidi${String.fromCodePoint(8238)}override.txt`,
      `arabic${String.fromCodePoint(1564)}mark.txt`,
      '   ',
      String.fromCodePoint(160, 8195),
    ];
    const staleManifest: ExtensionManifest = {
      version: swiftContract.supportedManifestVersion,
      sessions: [
        {
          id: 'sess_stale',
          title: 'Stale',
          files: [...canonicalNames, ...staleNames].map((name, index) => ({
            id: `stale_file_${index}`,
            name,
            mime: 'text/plain',
            size: 0,
          })),
        },
      ],
    };

    expect(rejectsUnnameableScalars).toBe(true);
    expect(rejectsWhitespaceOnly).toBe(true);
    expect(isValidArtifactName(String.raw`dir\report.csv`)).toBe(false);
    expect(isValidArtifactName(`../${String.fromCodePoint(0x0301)}escape.txt`)).toBe(false);
    expect(isValidArtifactName(`dir\\${String.fromCodePoint(0x0301)}report.csv`)).toBe(false);
    expect(isValidArtifactName(`bad${String.fromCodePoint(0)}name`)).toBe(false);
    for (const codePoint of [1, 127, 133, 173, 8203, 1564, 8238, 8294]) {
      expect(isValidArtifactName(`bad${String.fromCodePoint(codePoint)}name`)).toBe(false);
    }
    expect(isValidArtifactName('   ')).toBe(false);
    expect(isValidArtifactName(String.fromCodePoint(160, 8195))).toBe(false);
    expect(isValidArtifactName('quarterly report (2).md')).toBe(true);
    expect(isValidArtifactName('résumé — final.pdf')).toBe(true);
    expect(isSinglePathComponent(filenameFallback)).toBe(true);

    const items = enumerateSession(staleManifest, 'sess_stale');
    for (const [index, canonicalName] of canonicalNames.entries()) {
      expect(items[index]?.filename).toBe(canonicalName);
    }
    const filenames = items.map(item => item.filename);
    expect(new Set(filenames).size).toBe(filenames.length);
    for (const item of items.slice(canonicalNames.length)) {
      expect(item.filename).not.toBe(filenameFallback);
      expect(item.filename).not.toContain('/');
      expect(item.filename).not.toContain('\\');
      expect(item.filename).not.toContain(String.fromCodePoint(0));
      expect(isSinglePathComponent(item.filename)).toBe(true);
    }
    // The canonical `artifact.bin` keeps its name; the first stale fallback
    // takes the next free suffix instead of colliding with it.
    expect(items[canonicalNames.length]?.filename).toBe('artifact (2).bin');
  });

  it('disambiguates duplicate filenames in a stale manifest and bounds long ones', () => {
    const longName = `${'a'.repeat(196)}.txt`;
    const duplicateManifest: ExtensionManifest = {
      version: swiftContract.supportedManifestVersion,
      sessions: [
        {
          id: 'sess_duplicates',
          title: 'Duplicates',
          files: [longName, longName, longName, 'report.md', 'report.md', 'report (2).md'].map(
            (name, index) => ({
              id: `duplicate_file_${index}`,
              name,
              mime: 'text/plain',
              size: 0,
            })
          ),
        },
      ],
    };

    const items = enumerateSession(duplicateManifest, 'sess_duplicates');
    const filenames = items.map(item => item.filename);
    expect(new Set(filenames).size).toBe(filenames.length);
    for (const filename of filenames) {
      expect(isSinglePathComponent(filename)).toBe(true);
      expect(encoder.encode(filename).byteLength).toBeLessThanOrEqual(filenameMaxBytes);
    }
    expect(filenames.slice(3)).toEqual(['report.md', 'report (2).md', 'report (2) (2).md']);
  });

  it('shows an empty location until the app has mirrored something', () => {
    // Signed out, or a first run: there is no index at all, so the extension
    // reads no sessions and the root enumerates an empty list.
    expect(readMirrorAsExtension(null)).toBeNull();

    // A mirrored index with no sessions is the same empty location.
    const emptyIndex = serializeArtifactMirrorManifest({
      version: ARTIFACT_MIRROR_MANIFEST_VERSION,
      updatedAt: '2026-09-03T11:00:00.000Z',
      sessions: [],
    });
    const emptyManifest = readMirrorAsExtension(emptyIndex);
    expect(emptyManifest).not.toBeNull();
    expect(emptyManifest === null ? [] : enumerateRoot(emptyManifest)).toEqual([]);

    // And a session that produced no artifacts is an empty folder, not an error.
    const { manifest } = mirroredAsExtension();
    expect(enumerateSession(manifest, 'sess_03CD')).toEqual([]);
  });

  it('keeps a mirrored artifact inside its own session folder', () => {
    const { manifest } = mirroredAsExtension();
    // Ids come from stored session history, so the extension validates them
    // before they become a path (see `refuses an id that would walk out of its
    // session folder`). Every id the app actually writes passes that guard and
    // resolves to a path below the session folder it belongs to.
    for (const session of manifest.sessions) {
      const sessionDirectory = join(mirrorRoot, swiftContract.sessionsDirectoryName, session.id);
      for (const file of session.files) {
        const resolved = extensionFileURL(containerRoot, session.id, file.id);
        if (resolved === null) {
          throw new Error(`the extension refused ${session.id}/${file.id}`);
        }
        expect(resolved.startsWith(`${sessionDirectory}${sep}`)).toBe(true);
      }
      expect(
        enumerateSession(manifest, session.id).every(item =>
          item.identifier.startsWith(`${swiftContract.filePrefix}${session.id}/`)
        )
      ).toBe(true);
    }
  });

  it('refuses an id that would walk out of its session folder', () => {
    // The guard's clauses, as the extension declares them. This is what makes
    // the assertions below fail when the guard is deleted, loses a clause, or
    // stops being used where an id becomes a path.
    expect(safeComponentBody).toContain('!segment.isEmpty');
    expect(safePathBody).toContain('guard isSafeComponent(sessionId) else');
    expect(safePathBody).toContain('segments.allSatisfy { isSafeComponent(String($0)) }');
    // Both call sites: the resolver above, and the parser that turns an item
    // identifier back into a session and file id.
    expect(swiftSource).toContain(
      'guard ArtifactPath.isSafePath(sessionId: sessionId, fileId: fileId) else'
    );
    expect(swiftSource).toContain(
      'if ArtifactPath.isSafePath(sessionId: sessionId, fileId: fileId) {'
    );

    // Ids an index could carry. The ids the app writes are opaque and never
    // look like this, so the guard is the only thing between a tampered index
    // and a path: each of these resolves to no URL at all.
    const hostileIds: [sessionId: string, fileId: string][] = [
      ['../../etc', 'passwd'],
      ['sess_01HZ', '../../../etc/passwd'],
      ['sess_01HZ', '../../etc/passwd'],
      ['sess_01HZ', 'part/..'],
      ['sess_01HZ', '..'],
      ['sess_01HZ', ''],
      ['', 'part_a1'],
      // A whole-file id of `.` is refused by the `segment != "."` clause alone,
      // and a NUL byte is refused by the `!segment.contains("\0")` clause
      // alone: nothing else above exercises either one.
      ['sess_01HZ', '.'],
      ['sess_01HZ', 'part\u0000'],
    ];
    for (const [sessionId, fileId] of hostileIds) {
      expect(extensionFileURL(containerRoot, sessionId, fileId)).toBeNull();
    }

    // Teeth: without the guard the same components resolve above the session
    // folder — the escape `keeps a mirrored artifact inside its own session
    // folder` rejects — or out of the mirror entirely.
    const sessionDirectory = join(sessionsRoot, 'sess_01HZ');
    for (const escaped of [
      unguardedFileURL(containerRoot, 'sess_01HZ', '..'),
      unguardedFileURL(containerRoot, 'sess_01HZ', '../../etc/passwd'),
      unguardedFileURL(containerRoot, '../../etc', 'passwd'),
    ]) {
      expect(escaped.startsWith(`${sessionDirectory}${sep}`)).toBe(false);
    }
    expect(
      unguardedFileURL(containerRoot, 'sess_01HZ', '../../../etc/passwd').startsWith(
        `${mirrorRoot}${sep}`
      )
    ).toBe(false);
  });
});
