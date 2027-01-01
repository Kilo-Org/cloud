import type * as Fflate from 'fflate';
import { describe, expect, test, vi } from 'vitest';
import {
  decodeConfigArchive,
  decodeSkillBundleArchive,
  EXCLUDED_ARCHIVE_DIRECTORIES,
  EXCLUDED_ARCHIVE_METADATA_PATTERNS,
  EXCLUDED_ARCHIVE_ROOT_FILES,
  ImportArchiveError,
  isExcludedArchiveDirectoryName,
  isExcludedArchiveMetadataName,
  resolveConfigRoot,
  resolveSkillBundleRoot,
  type ImportArchiveErrorCode,
} from './index';
import {
  MAX_IMPORT_ARCHIVE_ENTRIES,
  MAX_IMPORT_ARCHIVE_EXPANDED_BYTES,
  MAX_IMPORT_ENCODED_LENGTH,
  MAX_IMPORT_ENTRY_EXPANDED_BYTES,
  MAX_IMPORT_ZIP_BYTES,
  isImportArchiveWithinLimit,
  isImportEncodedWithinLimit,
} from './limits';
import { buildStoredZip, buildZip } from './test-fixtures';

const inflatePushCounter = vi.hoisted(() => ({ count: 0 }));

vi.mock('fflate', async importOriginal => {
  const actual = await importOriginal<typeof Fflate>();
  class CountingInflate {
    private readonly inner: InstanceType<typeof actual.Inflate>;

    constructor(options: Fflate.InflateStreamOptions, callback?: Fflate.FlateStreamHandler) {
      this.inner = new actual.Inflate(options);
      if (callback !== undefined) this.inner.ondata = callback;
    }

    push(chunk: Uint8Array, final?: boolean): void {
      inflatePushCounter.count += 1;
      this.inner.push(chunk, final);
    }
  }
  return { ...actual, Inflate: CountingInflate };
});

function firstDeflatedEntryCompressedSize(zipBytes: Uint8Array): number {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdOffset = zipBytes.byteLength - 22;
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  expect(view.getUint32(centralOffset, true)).toBe(0x02014b50);
  return view.getUint32(centralOffset + 20, true);
}

function firstEntryDataStart(zipBytes: Uint8Array): number {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdOffset = zipBytes.byteLength - 22;
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  const localOffset = view.getUint32(centralOffset + 42, true);
  return (
    localOffset +
    30 +
    view.getUint16(localOffset + 26, true) +
    view.getUint16(localOffset + 28, true)
  );
}

function expectArchiveError(run: () => unknown, code: ImportArchiveErrorCode): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ImportArchiveError);
    expect((error as ImportArchiveError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ImportArchiveError with code ${code}`);
}

describe('resolveConfigRoot', () => {
  test('strips an unrecognized outer wrapper directory', () => {
    expect(resolveConfigRoot(['my-config/agent/reviewer.md'])).toBe('my-config');
    expect(resolveConfigRoot(['.kilo/command/fix.md', '.kilo/skills/deploy/SKILL.md'])).toBe(
      '.kilo'
    );
  });

  test('keeps a sole top-level directory that is a known config directory name', () => {
    expect(resolveConfigRoot(['agent/reviewer.md'])).toBeNull();
    expect(resolveConfigRoot(['agents/reviewer.md', 'commands/fix.md'])).toBeNull();
    expect(resolveConfigRoot(['skills/deploy/SKILL.md'])).toBeNull();
    expect(resolveConfigRoot(['instructions/style.md'])).toBeNull();
  });

  test('keeps a bare config file and mixed roots', () => {
    expect(resolveConfigRoot(['kilo.jsonc'])).toBeNull();
    expect(resolveConfigRoot(['kilo.json', 'agent/reviewer.md'])).toBeNull();
  });
});

describe('resolveSkillBundleRoot', () => {
  test('strips a sole top-level directory even when it is a config directory name', () => {
    expect(resolveSkillBundleRoot(['commands/SKILL.md'])).toBe('commands');
    expect(resolveSkillBundleRoot(['skills/deploy/SKILL.md'])).toBe('skills');
    expect(resolveSkillBundleRoot(['my-skill/SKILL.md'])).toBe('my-skill');
  });

  test('keeps a bundle already rooted at SKILL.md', () => {
    expect(resolveSkillBundleRoot(['SKILL.md'])).toBeNull();
    expect(resolveSkillBundleRoot(['SKILL.md', 'helper.txt'])).toBeNull();
  });

  test('keeps mixed roots with a stray root file', () => {
    expect(resolveSkillBundleRoot(['my-skill/SKILL.md', 'README.md'])).toBeNull();
  });
});

describe('decodeConfigArchive', () => {
  test('decodes entries and strips a wrapper directory', () => {
    const decoded = decodeConfigArchive(
      buildZip({ 'my-config/agent/reviewer.md': 'Review.', 'my-config/kilo.jsonc': '{}' })
    );
    expect(decoded.entries.map(entry => entry.path).sort()).toEqual([
      'agent/reviewer.md',
      'kilo.jsonc',
    ]);
    expect(decoded.issues).toEqual([]);
  });

  test('does not strip a wrapper that also names a top-level file', () => {
    const zip = buildZip({ foo: 'Root file', 'foo/bar.md': 'Nested file' });
    for (const decode of [decodeConfigArchive, decodeSkillBundleArchive]) {
      expect(
        decode(zip)
          .entries.map(entry => entry.path)
          .sort()
      ).toEqual(['foo', 'foo/bar.md']);
    }
  });

  test('rejects a deflated member whose declared expanded size is too small', () => {
    const zip = buildZip({
      'instructions/big.md': 'x'.repeat(MAX_IMPORT_ENTRY_EXPANDED_BYTES + 1),
    });
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const centralOffset = view.getUint32(zip.byteLength - 6, true);
    expect(view.getUint32(centralOffset, true)).toBe(0x02014b50);
    expect(view.getUint16(centralOffset + 10, true)).toBe(8);
    view.setUint32(centralOffset + 24, 1, true);

    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('decodes an entry name with invalid UTF-8 bytes without aborting', () => {
    const zip = buildStoredZip([{ path: 'a', content: 'x' }]);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const centralOffset = view.getUint32(zip.byteLength - 6, true);
    const localOffset = view.getUint32(centralOffset + 42, true);
    zip[localOffset + 30] = 0xff;
    zip[centralOffset + 46] = 0xff;

    const decoded = decodeConfigArchive(zip);
    expect(decoded.entries).toEqual([{ path: '\uFFFD', content: 'x' }]);
  });

  test('keeps an unwrapped single-category archive at its root', () => {
    const decoded = decodeConfigArchive(buildZip({ 'agent/reviewer.md': 'Review.' }));
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
  });

  test('shares canonical archive exclusion definitions across consumers', () => {
    expect(EXCLUDED_ARCHIVE_DIRECTORIES).toEqual(['node_modules', '.git', '__MACOSX']);
    expect(EXCLUDED_ARCHIVE_METADATA_PATTERNS).toEqual([
      '.DS_Store',
      '._*',
      'Thumbs.db',
      'desktop.ini',
    ]);
    expect(EXCLUDED_ARCHIVE_ROOT_FILES).toContain('package.json');
    expect(EXCLUDED_ARCHIVE_ROOT_FILES).toContain('.bash-permission-migrated');
    expect(isExcludedArchiveDirectoryName('NODE_MODULES')).toBe(true);
    expect(isExcludedArchiveMetadataName('._SKILL.md')).toBe(true);
    expect(isExcludedArchiveMetadataName('THUMBS.DB')).toBe(true);
    expect(isExcludedArchiveDirectoryName('skills')).toBe(false);
  });

  test('skips junk entries and directory members', () => {
    const decoded = decodeConfigArchive(
      buildZip({
        'agent/reviewer.md': 'Review.',
        '__MACOSX/agent/._reviewer.md': 'junk',
        'node_modules/pkg/index.js': 'junk',
        '.git/HEAD': 'junk',
        '.DS_Store': 'junk',
        'agent/': '',
      })
    );
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
  });

  test('skips AppleDouble companion entries at any depth', () => {
    const decoded = decodeConfigArchive(
      buildZip({
        'agent/reviewer.md': 'Review.',
        'agent/._reviewer.md': 'junk',
        '._SKILL.md': 'junk',
      })
    );
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
  });

  test('decodes a skill bundle rooted under a reserved config directory name', () => {
    const decoded = decodeSkillBundleArchive(
      buildZip({ 'commands/SKILL.md': '# Skill', 'commands/helper.txt': 'Helper.' })
    );
    expect(decoded.entries.map(entry => entry.path).sort()).toEqual(['SKILL.md', 'helper.txt']);
  });

  test('keeps a skill bundle already rooted at SKILL.md', () => {
    const decoded = decodeSkillBundleArchive(buildZip({ 'SKILL.md': '# Skill' }));
    expect(decoded.entries.map(entry => entry.path)).toEqual(['SKILL.md']);
  });

  test('reports invalid entry paths as warnings instead of dropping them silently', () => {
    const decoded = decodeConfigArchive(
      buildZip({ 'agent/reviewer.md': 'Review.', '/etc/passwd': 'nope' })
    );
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
    const issue = decoded.issues.find(candidate => candidate.code === 'invalid-entry-path');
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('warning');
    expect(issue?.path).toBe('/etc/passwd');
  });

  test('reports non-UTF-8 entries as unreadable instead of dropping them silently', () => {
    const decoded = decodeConfigArchive(
      buildZip({
        'agent/reviewer.md': 'Review.',
        'agent/binary.bin': new Uint8Array([0xff, 0xfe, 0x00, 0x01]),
      })
    );
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
    const issue = decoded.issues.find(candidate => candidate.code === 'unreadable-entry');
    expect(issue?.severity).toBe('warning');
    expect(issue?.path).toBe('agent/binary.bin');
  });

  test('rejects an archive over the derived compressed cap', () => {
    expectArchiveError(
      () => decodeConfigArchive(new Uint8Array(MAX_IMPORT_ZIP_BYTES + 1)),
      'archive-too-large'
    );
  });

  test('accepts an archive at the compressed cap and fails as an invalid archive instead', () => {
    expect(isImportArchiveWithinLimit({ byteLength: MAX_IMPORT_ZIP_BYTES })).toBe(true);
    expect(isImportArchiveWithinLimit({ byteLength: MAX_IMPORT_ZIP_BYTES + 1 })).toBe(false);
    expectArchiveError(
      () => decodeConfigArchive(new Uint8Array(MAX_IMPORT_ZIP_BYTES)),
      'invalid-archive'
    );
  });

  test('enforces the encoded request-body budget before decoding', () => {
    expect(isImportEncodedWithinLimit('a'.repeat(MAX_IMPORT_ENCODED_LENGTH))).toBe(true);
    expect(isImportEncodedWithinLimit('a'.repeat(MAX_IMPORT_ENCODED_LENGTH + 1))).toBe(false);
  });

  test('rejects repeated ZIP member paths before building a keyed map', () => {
    const zip = buildStoredZip([
      { path: 'agent/reviewer.md', content: 'First.' },
      { path: 'agent/reviewer.md', content: 'Second.' },
    ]);
    expectArchiveError(() => decodeConfigArchive(zip), 'duplicate-entry');
  });

  test('reports an over-limit entry as an issue naming the entry', () => {
    const oversized = new Uint8Array(MAX_IMPORT_ENTRY_EXPANDED_BYTES + 1);
    const decoded = decodeConfigArchive(
      buildZip({ 'agent/reviewer.md': 'Review.', 'agent/huge.md': oversized })
    );
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
    const issue = decoded.issues.find(candidate => candidate.code === 'entry-too-large');
    expect(issue?.severity).toBe('error');
    expect(issue?.path).toBe('agent/huge.md');
    expect(issue?.message).toContain('agent/huge.md');
  });

  test('aborts when the entry count exceeds its limit', () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < MAX_IMPORT_ARCHIVE_ENTRIES + 1; index += 1) {
      files[`agent/agent-${index}.md`] = 'Review.';
    }
    expectArchiveError(() => decodeConfigArchive(buildZip(files)), 'archive-entry-count-exceeded');
  });

  test('aborts on a highly compressible archive that passes the compressed cap but exceeds the aggregate cap', () => {
    const oneMiB = new Uint8Array(MAX_IMPORT_ENTRY_EXPANDED_BYTES);
    const files: Record<string, Uint8Array> = {};
    const entriesNeeded =
      Math.floor(MAX_IMPORT_ARCHIVE_EXPANDED_BYTES / MAX_IMPORT_ENTRY_EXPANDED_BYTES) + 1;
    for (let index = 0; index < entriesNeeded; index += 1) {
      files[`instructions/big-${index}.md`] = oneMiB;
    }
    const zip = buildZip(files);
    expect(zip.byteLength).toBeLessThan(MAX_IMPORT_ZIP_BYTES);
    expectArchiveError(() => decodeConfigArchive(zip), 'archive-expansion-limit-exceeded');
  });

  test('rejects a stored member whose declared sizes are inconsistent', () => {
    const zip = buildStoredZip([
      {
        path: 'agent/reviewer.md',
        content: 'Review.',
        declaredCompressedSize: 6,
        declaredOriginalSize: 7,
      },
    ]);
    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('reports a consistently oversized stored member from its allocation size', () => {
    const oversized = MAX_IMPORT_ENTRY_EXPANDED_BYTES + 1;
    const zip = buildStoredZip([{ path: 'agent/huge.md', content: new Uint8Array(oversized) }]);
    const decoded = decodeConfigArchive(zip);
    const issue = decoded.issues.find(candidate => candidate.code === 'entry-too-large');
    expect(issue?.severity).toBe('error');
    expect(issue?.path).toBe('agent/huge.md');
  });

  test('rejects overlapping stored Central Directory offsets', () => {
    const zip = buildStoredZip([
      { path: 'agent/a.md', content: 'First' },
      { path: 'agent/b.md', content: 'Third', declaredOffset: 0 },
    ]);
    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('rejects overlapping deflated Central Directory offsets', () => {
    const zip = buildZip({ 'agent/a.md': 'a'.repeat(1000), 'agent/b.md': 'b'.repeat(1000) });
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    let eocdOffset = zip.byteLength - 22;
    while (eocdOffset >= 0 && view.getUint32(eocdOffset, true) !== 0x06054b50) {
      eocdOffset -= 1;
    }
    const centralOffset = view.getUint32(eocdOffset + 16, true);
    const firstEntryEnd =
      centralOffset +
      46 +
      view.getUint16(centralOffset + 28, true) +
      view.getUint16(centralOffset + 30, true) +
      view.getUint16(centralOffset + 32, true);
    const firstLocalOffset = view.getUint32(centralOffset + 42, true);
    expect(view.getUint16(centralOffset + 10, true)).toBe(8);
    expect(view.getUint16(firstEntryEnd + 10, true)).toBe(8);
    view.setUint32(firstEntryEnd + 42, firstLocalOffset, true);

    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('counts directory and junk members against the entry limit before filtering', () => {
    const directories = Array.from({ length: MAX_IMPORT_ARCHIVE_ENTRIES + 1 }, (_, index) => ({
      path: `agent-${index}/`,
      content: '',
    }));
    expectArchiveError(
      () => decodeConfigArchive(buildStoredZip(directories)),
      'archive-entry-count-exceeded'
    );

    const junk: Record<string, string> = {};
    for (let index = 0; index < MAX_IMPORT_ARCHIVE_ENTRIES + 1; index += 1) {
      junk[`__MACOSX/junk-${index}.txt`] = 'junk';
    }
    expectArchiveError(() => decodeConfigArchive(buildZip(junk)), 'archive-entry-count-exceeded');
  });

  test('uses bounded 8192-byte inflate input chunks on seeded incompressible data', () => {
    let state = 0x9e3779b9;
    let content = '';
    for (let index = 0; index < 32768; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      content += String.fromCharCode(0x20 + ((state >>> 12) % 95));
    }
    const zip = buildZip({ 'agent/seed.md': content });
    const compressedSize = firstDeflatedEntryCompressedSize(zip);
    expect(compressedSize).toBeGreaterThan(16 * 1024);

    inflatePushCounter.count = 0;
    const decoded = decodeConfigArchive(zip);
    expect(decoded.entries).toEqual([{ path: 'agent/seed.md', content }]);
    expect(decoded.issues).toEqual([]);
    expect(inflatePushCounter.count).toBe(Math.max(1, Math.ceil(compressedSize / 8192)));
  });

  test('streams multibyte UTF-8 across DEFLATE chunks and strips a leading BOM', () => {
    let state = 0x12345678;
    const parts: string[] = [];
    for (let index = 0; index < 32768; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      parts.push(String.fromCharCode(0x20 + ((state >>> 12) % 95)));
      if (index % 7 === 0) parts.push('€');
    }
    const content = `\uFEFF${parts.join('')}`;
    const decoded = decodeConfigArchive(buildZip({ 'agent/unicode.md': content }));
    expect(decoded.issues).toEqual([]);
    expect(decoded.entries).toEqual([{ path: 'agent/unicode.md', content: content.slice(1) }]);
  });

  test('reports truncated trailing UTF-8 from a deflated entry as unreadable', () => {
    const decoded = decodeConfigArchive(
      buildZip({
        'agent/ok.md': 'ok',
        'agent/truncated.bin': new Uint8Array([0x61, 0x62, 0xe2, 0x82]),
      })
    );
    expect(decoded.entries).toEqual([{ path: 'agent/ok.md', content: 'ok' }]);
    expect(decoded.issues).toEqual([
      expect.objectContaining({
        severity: 'warning',
        code: 'unreadable-entry',
        path: 'agent/truncated.bin',
      }),
    ]);
  });

  test('decodes stored entries from a subarray and strips a leading BOM', () => {
    const decoded = decodeConfigArchive(
      buildStoredZip([
        { path: 'agent/bom.md', content: new Uint8Array([0xef, 0xbb, 0xbf, 0x61]) },
        { path: 'agent/bad.bin', content: new Uint8Array([0xff]) },
      ])
    );
    expect(decoded.entries).toEqual([{ path: 'agent/bom.md', content: 'a' }]);
    expect(decoded.issues).toEqual([
      expect.objectContaining({
        severity: 'warning',
        code: 'unreadable-entry',
        path: 'agent/bad.bin',
      }),
    ]);
  });

  test('rejects a declared-size mismatch before reporting streamed invalid UTF-8', () => {
    const zip = buildZip({ 'agent/bad.md': new Uint8Array([0xff]) });
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const eocdOffset = zip.byteLength - 22;
    const centralOffset = view.getUint32(eocdOffset + 16, true);
    view.setUint32(centralOffset + 24, 2, true);
    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('rejects a malformed deflated stream instead of reporting invalid UTF-8', () => {
    const zip = buildZip({ 'agent/bad.md': new Uint8Array([0xff, 0xff, 0xff, 0xff]) });
    const dataStart = firstEntryDataStart(zip);
    const firstByte = zip[dataStart] ?? 0;
    zip[dataStart] = (firstByte & 0xf8) | 0x07;
    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('rejects a deflated member expanding beyond its declared size during streaming', () => {
    const zip = buildZip({
      'instructions/big.md': new Uint8Array(MAX_IMPORT_ENTRY_EXPANDED_BYTES + 1).fill(0xff),
    });
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const eocdOffset = zip.byteLength - 22;
    const centralOffset = view.getUint32(eocdOffset + 16, true);
    view.setUint32(centralOffset + 24, 1, true);
    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('exposes typed archive error codes', () => {
    const code: ImportArchiveErrorCode = 'invalid-archive';
    expect(new ImportArchiveError(code, 'boom').code).toBe('invalid-archive');
  });
});
