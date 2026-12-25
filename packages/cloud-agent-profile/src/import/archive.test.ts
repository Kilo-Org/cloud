import { describe, expect, test } from 'vitest';
import {
  decodeConfigArchive,
  decodeSkillBundleArchive,
  ImportArchiveError,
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

  test('ignores excluded root files when resolving a wrapper directory', () => {
    expect(resolveConfigRoot(['package.json', 'my-config/agent/reviewer.md'])).toBe('my-config');
    expect(resolveConfigRoot(['package.json', 'agent/reviewer.md'])).toBeNull();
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

  test('skips junk entries and directory members', () => {
    const decoded = decodeConfigArchive(
      buildZip({
        'agent/reviewer.md': 'Review.',
        '__MACOSX/agent/._reviewer.md': 'junk',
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

  test('skips excluded root config files while preserving same-named nested files', () => {
    const decoded = decodeConfigArchive(
      buildZip({
        'package.json': '{}',
        'pnpm-lock.yaml': 'lock',
        'tui.json': '{}',
        'agent/reviewer.md': 'Review.',
        'agent/package.json': '{"nested":true}',
        'skills/deploy/tui.json': '{}',
      })
    );
    expect(decoded.entries.map(entry => entry.path).sort()).toEqual([
      'agent/package.json',
      'agent/reviewer.md',
      'skills/deploy/tui.json',
    ]);
  });

  test('skips excluded root config files under a wrapper directory', () => {
    const decoded = decodeConfigArchive(
      buildZip({
        'my-config/package.json': '{}',
        'my-config/tui.json': '{}',
        'my-config/pnpm-lock.yaml': 'lock',
        'my-config/agent/reviewer.md': 'Review.',
        'my-config/agent/package.json': '{"nested":true}',
      })
    );
    expect(decoded.entries.map(entry => entry.path).sort()).toEqual([
      'agent/package.json',
      'agent/reviewer.md',
    ]);
  });

  test('skips excluded root files that sit beside a wrapper directory', () => {
    const decoded = decodeConfigArchive(
      buildZip({
        'package.json': '{}',
        'my-config/package.json': '{}',
        'my-config/tui.json': '{}',
        'my-config/kilo.json': '{}',
        'my-config/agent/reviewer.md': 'Review.',
      })
    );
    expect(decoded.entries.map(entry => entry.path).sort()).toEqual([
      'agent/reviewer.md',
      'kilo.json',
    ]);
  });

  test('ignores duplicate and oversized excluded root files under a wrapper', () => {
    const duplicate = buildStoredZip([
      { path: 'my-config/package.json', content: '{}' },
      { path: 'my-config/package.json', content: '{}' },
      { path: 'my-config/agent/reviewer.md', content: 'Review.' },
    ]);
    expect(decodeConfigArchive(duplicate)).toEqual({
      entries: [{ path: 'agent/reviewer.md', content: 'Review.' }],
      issues: [],
    });

    const oversized = buildZip({
      'my-config/package.json': 'x'.repeat(MAX_IMPORT_ENTRY_EXPANDED_BYTES + 1),
      'my-config/agent/reviewer.md': 'Review.',
    });
    expect(decodeConfigArchive(oversized)).toEqual({
      entries: [{ path: 'agent/reviewer.md', content: 'Review.' }],
      issues: [],
    });
  });

  test('excludes wrapped root files before aggregate expansion accounting', () => {
    const oneMiB = new Uint8Array(MAX_IMPORT_ENTRY_EXPANDED_BYTES);
    const files: Record<string, Uint8Array> = {
      'my-config/package.json': oneMiB,
    };
    const validEntries = MAX_IMPORT_ARCHIVE_EXPANDED_BYTES / MAX_IMPORT_ENTRY_EXPANDED_BYTES;
    for (let index = 0; index < validEntries; index += 1) {
      files[`my-config/agent/reviewer-${index}.md`] = oneMiB;
    }
    const decoded = decodeConfigArchive(buildZip(files));
    expect(decoded.issues).toEqual([]);
    expect(decoded.entries).toHaveLength(validEntries);
  });

  test('keeps root companion files in a skill bundle while skipping metadata and directories', () => {
    const decoded = decodeSkillBundleArchive(
      buildZip({
        'deploy/SKILL.md': '# Skill',
        'deploy/package.json': '{}',
        'deploy/tui.json': '{}',
        'deploy/._package.json': 'junk',
        'deploy/node_modules/pkg/index.js': 'junk',
      })
    );
    expect(decoded.entries.map(entry => entry.path).sort()).toEqual([
      'SKILL.md',
      'package.json',
      'tui.json',
    ]);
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

  test('exposes typed archive error codes', () => {
    const code: ImportArchiveErrorCode = 'invalid-archive';
    expect(new ImportArchiveError(code, 'boom').code).toBe('invalid-archive');
  });
});
