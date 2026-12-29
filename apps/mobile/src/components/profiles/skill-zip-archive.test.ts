/* eslint-disable max-lines -- one pure suite keeps the archive decoding, expansion limits, UTF-8, and slug contracts together */
/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
import {
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  SKILL_NAME_PATTERN,
} from '@kilocode/app-shared/agent-profile';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';

import {
  extractSkillZip,
  extractSkillZipBytes,
  MAX_SKILL_ARCHIVE_EXPANDED_BYTES,
  MAX_SKILL_ENTRY_EXPANDED_BYTES,
  MAX_SKILL_ZIP_BYTES,
  MAX_SKILL_ZIP_ENTRIES,
  skillBaseName,
  SkillZipError,
  type SkillZipErrorCode,
  uniqueSkillName,
} from './skill-zip-archive';

const SKILL_MD = ['---', 'name: Code Review', 'description: Reviews code', '---', 'Body'].join(
  '\n'
);

type ZipInput = string | Uint8Array;
type ZipOptions = Parameters<typeof zipSync>[1];

function makeZipFromPairs(
  pairs: readonly (readonly [string, ZipInput])[],
  options?: ZipOptions
): Uint8Array {
  const data: Record<string, Uint8Array> = Object.create(null);
  for (const [name, value] of pairs) {
    data[name] = typeof value === 'string' ? strToU8(value) : value;
  }
  return zipSync(data, options);
}

function makeZip(entries: Record<string, ZipInput>, options?: ZipOptions): Uint8Array {
  return makeZipFromPairs(Object.entries(entries), options);
}

function errorCode(run: () => unknown): SkillZipErrorCode | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof SkillZipError) {
      return error.code;
    }
    throw error;
  }
  return undefined;
}

async function asyncErrorCode(run: () => Promise<unknown>): Promise<SkillZipErrorCode | undefined> {
  try {
    await run();
  } catch (error) {
    if (error instanceof SkillZipError) {
      return error.code;
    }
    throw error;
  }
  return undefined;
}

function fakeFile(bytes: Uint8Array, options?: { readResult?: Uint8Array; rejectRead?: boolean }) {
  const readBytes = vi.fn((_length: number) => {
    if (options?.rejectRead) {
      return Promise.reject(new Error('read failed'));
    }
    return Promise.resolve(options?.readResult ?? bytes);
  });
  const close = vi.fn();
  return {
    file: { open: () => ({ readBytes, close }) },
    readBytes,
    close,
  };
}

function patchZip(
  zip: Uint8Array,
  patch: (view: DataView, eocdOffset: number) => void
): Uint8Array {
  const copy = new Uint8Array(zip);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  let eocdOffset = -1;
  for (let offset = copy.byteLength - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('test zip has no EOCD');
  }
  patch(view, eocdOffset);
  return copy;
}

describe('extractSkillZipBytes', () => {
  it('extracts SKILL.md and companion files from a root bundle', () => {
    const bundle = extractSkillZipBytes(
      makeZip({
        'SKILL.md': SKILL_MD,
        'references/guide.md': 'Guide body',
      })
    );

    expect(bundle.rawMarkdown).toBe(SKILL_MD);
    expect(bundle.files).toEqual({ 'references/guide.md': 'Guide body' });
    expect(bundle.frontmatterName).toBe('Code Review');
    expect(bundle.frontmatterDescription).toBe('Reviews code');
  });

  it('strips a sole outer wrapper directory and filters junk entries', () => {
    const bundle = extractSkillZipBytes(
      makeZip({
        'my-skill/SKILL.md': SKILL_MD,
        'my-skill/refs/guide.md': 'Guide',
        'my-skill/node_modules/pkg/index.js': 'junk',
        'my-skill/.git/config': 'junk',
        'my-skill/.DS_Store': 'junk',
        'my-skill/._SKILL.md': 'junk',
        'my-skill/Thumbs.db': 'junk',
        'my-skill/desktop.ini': 'junk',
        '__MACOSX/my-skill/._SKILL.md': 'junk',
      })
    );

    expect(bundle.rawMarkdown).toBe(SKILL_MD);
    expect(bundle.files).toEqual({ 'refs/guide.md': 'Guide' });
  });

  it('omits files when there are no companion files', () => {
    const bundle = extractSkillZipBytes(makeZip({ 'SKILL.md': SKILL_MD }));
    expect('files' in bundle).toBe(false);
  });

  it('rejects a missing SKILL.md', () => {
    expect(errorCode(() => extractSkillZipBytes(makeZip({ 'README.md': 'No skill' })))).toBe(
      'missing-skill-md'
    );
  });

  it('rejects duplicate SKILL.md entries regardless of case', () => {
    expect(
      errorCode(() => extractSkillZipBytes(makeZip({ 'SKILL.md': SKILL_MD, 'skill.md': SKILL_MD })))
    ).toBe('duplicate-skill-md');
  });

  it('rejects an empty SKILL.md', () => {
    expect(errorCode(() => extractSkillZipBytes(makeZip({ 'SKILL.md': '  \n\t' })))).toBe(
      'empty-skill-md'
    );
  });

  it('rejects an oversized SKILL.md', () => {
    expect(
      errorCode(() =>
        extractSkillZipBytes(makeZip({ 'SKILL.md': 'a'.repeat(MAX_SKILL_MARKDOWN_LENGTH + 1) }))
      )
    ).toBe('skill-md-too-large');
  });

  it('rejects an oversized frontmatter description', () => {
    const markdown = [
      '---',
      'name: huge-description',
      `description: ${'d'.repeat(MAX_SKILL_DESCRIPTION_LENGTH + 1)}`,
      '---',
      'Body',
    ].join('\n');
    expect(errorCode(() => extractSkillZipBytes(makeZip({ 'SKILL.md': markdown })))).toBe(
      'description-too-long'
    );
  });

  it('rejects invalid companion file paths and limits', () => {
    expect(
      errorCode(() => extractSkillZipBytes(makeZip({ 'SKILL.md': SKILL_MD, 'bad name.txt': 'x' })))
    ).toBe('invalid-companion-file');
    expect(
      errorCode(() => extractSkillZipBytes(makeZip({ 'SKILL.md': SKILL_MD, '../escape.txt': 'x' })))
    ).toBe('invalid-archive');

    const tooMany: Record<string, string> = { 'SKILL.md': SKILL_MD };
    for (let index = 0; index <= MAX_SKILL_COMPANION_FILES; index += 1) {
      tooMany[`files/${index}.txt`] = 'x';
    }
    expect(errorCode(() => extractSkillZipBytes(makeZip(tooMany)))).toBe('invalid-companion-file');
  });

  it('keeps a __proto__ companion path as an own property without polluting prototypes', () => {
    const zip = makeZip({ 'SKILL.md': SKILL_MD, prototype: 'value' });
    const needle = strToU8('prototype');
    const replacement = strToU8('__proto__');
    for (let offset = 0; offset <= zip.length - needle.length; offset += 1) {
      if (needle.every((byte, index) => zip[offset + index] === byte)) {
        zip.set(replacement, offset);
      }
    }
    const bundle = extractSkillZipBytes(zip);
    const files = bundle.files ?? {};
    expect(Object.getPrototypeOf(files)).toBe(Object.prototype);
    expect(Object.hasOwn(files, '__proto__')).toBe(true);
  });

  it('rejects invalid UTF-8 file contents', () => {
    expect(
      errorCode(() =>
        extractSkillZipBytes(
          makeZip({
            'SKILL.md': SKILL_MD,
            'binary.txt': new Uint8Array([0xff, 0xfe]),
          })
        )
      )
    ).toBe('invalid-text');
  });

  it('rejects an empty archive', () => {
    expect(errorCode(() => extractSkillZipBytes(makeZip({})))).toBe('empty-archive');
  });

  it('rejects too many entries before decoding', () => {
    const entries: Record<string, string> = { 'SKILL.md': SKILL_MD };
    for (let index = 0; index < MAX_SKILL_ZIP_ENTRIES; index += 1) {
      entries[`files/${index}.txt`] = 'x';
    }
    expect(errorCode(() => extractSkillZipBytes(makeZip(entries)))).toBe('too-many-entries');
  });

  it('enforces the per-entry expanded size cap', () => {
    const large = new Uint8Array(MAX_SKILL_ENTRY_EXPANDED_BYTES + 1);
    large.fill(0x61);
    expect(
      errorCode(() =>
        extractSkillZipBytes(makeZip({ 'SKILL.md': SKILL_MD, 'large.txt': large }, { level: 0 }))
      )
    ).toBe('expansion-limit');
  });

  it('enforces the aggregate expanded size cap', () => {
    const chunk = new Uint8Array(MAX_SKILL_ENTRY_EXPANDED_BYTES);
    chunk.fill(0x61);
    const entries: Record<string, Uint8Array> = { 'SKILL.md': strToU8(SKILL_MD) };
    const count = Math.floor(MAX_SKILL_ARCHIVE_EXPANDED_BYTES / MAX_SKILL_ENTRY_EXPANDED_BYTES);
    for (let index = 0; index <= count; index += 1) {
      entries[`chunks/${index}.txt`] = chunk;
    }
    expect(errorCode(() => extractSkillZipBytes(zipSync(entries, { level: 1 })))).toBe(
      'expansion-limit'
    );
  });

  it('rejects malformed, encrypted, unsupported, ZIP64, and multi-disk archives', () => {
    const valid = makeZip({ 'SKILL.md': SKILL_MD });

    expect(errorCode(() => extractSkillZipBytes(valid.slice(0, 10)))).toBe('invalid-archive');
    expect(
      errorCode(() =>
        extractSkillZipBytes(
          patchZip(valid, (view, eocd) => {
            const centralOffset = view.getUint32(eocd + 16, true);
            view.setUint16(centralOffset + 8, 0x0001, true);
          })
        )
      )
    ).toBe('invalid-archive');
    expect(
      errorCode(() =>
        extractSkillZipBytes(
          patchZip(valid, (view, eocd) => {
            const centralOffset = view.getUint32(eocd + 16, true);
            view.setUint16(centralOffset + 10, 12, true);
          })
        )
      )
    ).toBe('invalid-archive');
    expect(
      errorCode(() =>
        extractSkillZipBytes(
          patchZip(valid, (view, eocd) => {
            view.setUint16(eocd + 10, 0xffff, true);
          })
        )
      )
    ).toBe('invalid-archive');
    expect(
      errorCode(() =>
        extractSkillZipBytes(
          patchZip(valid, (view, eocd) => {
            view.setUint16(eocd + 4, 1, true);
          })
        )
      )
    ).toBe('invalid-archive');
  });

  it('rejects stored entries whose declared sizes disagree', () => {
    const valid = makeZip({ 'SKILL.md': SKILL_MD }, { level: 0 });
    const inconsistent = patchZip(valid, (view, eocd) => {
      const centralOffset = view.getUint32(eocd + 16, true);
      const originalSize = view.getUint32(centralOffset + 24, true);
      view.setUint32(centralOffset + 20, originalSize - 1, true);
    });
    expect(errorCode(() => extractSkillZipBytes(inconsistent))).toBe('invalid-archive');
  });
});

describe('extractSkillZip', () => {
  it('rejects a non-zip filename before opening the file', async () => {
    const { file, readBytes } = fakeFile(makeZip({ 'SKILL.md': SKILL_MD }));
    expect(await asyncErrorCode(() => extractSkillZip({ name: 'skills.txt', file }))).toBe(
      'not-zip'
    );
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('rejects a reported size over 5 MB before opening the file', async () => {
    const { file, readBytes } = fakeFile(makeZip({ 'SKILL.md': SKILL_MD }));
    expect(
      await asyncErrorCode(() =>
        extractSkillZip({
          name: 'skills.zip',
          size: MAX_SKILL_ZIP_BYTES + 1,
          file,
        })
      )
    ).toBe('too-large');
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('reads at most MAX + 1 bytes and rejects an oversized file', async () => {
    const oversized = new Uint8Array(MAX_SKILL_ZIP_BYTES + 1);
    const { file, readBytes, close } = fakeFile(oversized);
    expect(await asyncErrorCode(() => extractSkillZip({ name: 'skills.zip', file }))).toBe(
      'too-large'
    );
    expect(readBytes).toHaveBeenCalledWith(MAX_SKILL_ZIP_BYTES + 1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the file handle when the read fails', async () => {
    const { file, close } = fakeFile(new Uint8Array(), { rejectRead: true });
    await expect(extractSkillZip({ name: 'skills.zip', file })).rejects.toThrow('read failed');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('decodes a valid archive under the byte cap', async () => {
    const { file, readBytes, close } = fakeFile(makeZip({ 'SKILL.md': SKILL_MD }));
    const bundle = await extractSkillZip({ name: 'My Skill.zip', size: 100, file });
    expect(bundle.rawMarkdown).toBe(SKILL_MD);
    expect(readBytes).toHaveBeenCalledWith(MAX_SKILL_ZIP_BYTES + 1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('skillBaseName and uniqueSkillName', () => {
  it('folds frontmatter names and zip filenames into valid slugs', () => {
    expect(skillBaseName('Café Skill!', 'ignored.zip')).toBe('cafe-skill');
    expect(skillBaseName(undefined, 'My Cool Skill.zip')).toBe('my-cool-skill');
    expect(skillBaseName('!!!', 'My Skill.zip')).toBe('my-skill');
    expect(skillBaseName('!!!', '---.zip')).toBe('skill');
    expect(skillBaseName('  ', 'my-skill.zip')).toBe('my-skill');
  });

  it('keeps derived names inside the length bound without trailing dashes', () => {
    const long = `${'a'.repeat(MAX_SKILL_NAME_LENGTH - 1)}-tail`;
    const name = skillBaseName(long, 'ignored.zip');
    expect(name.length).toBeLessThanOrEqual(MAX_SKILL_NAME_LENGTH);
    expect(name.endsWith('-')).toBe(false);
    expect(SKILL_NAME_PATTERN.test(name)).toBe(true);
  });

  it('deduplicates against existing names while staying within the length bound', () => {
    expect(uniqueSkillName('my-skill', new Set())).toBe('my-skill');
    expect(uniqueSkillName('my-skill', new Set(['my-skill']))).toBe('my-skill-2');
    expect(uniqueSkillName('my-skill', new Set(['my-skill', 'my-skill-2']))).toBe('my-skill-3');

    const full = 'a'.repeat(MAX_SKILL_NAME_LENGTH);
    const next = uniqueSkillName(full, new Set([full]));
    expect(next.length).toBeLessThanOrEqual(MAX_SKILL_NAME_LENGTH);
    expect(SKILL_NAME_PATTERN.test(next)).toBe(true);
    expect(next).toBe(`${'a'.repeat(MAX_SKILL_NAME_LENGTH - 2)}-2`);
  });
});
