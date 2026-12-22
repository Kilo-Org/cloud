/**
 * The skill tab's ZIP adapter must preserve the pre-migration skill-ZIP
 * contract while the shared decoder owns archive mechanics: strip the sole
 * outer directory (even one named like a config category), ignore OS metadata,
 * and reject an archive that skipped an entry instead of importing a partial
 * skill. A decoder warning must not become a silent companion-file omission.
 */
import { describe, expect, test } from '@jest/globals';
import { buildZip } from '@kilocode/cloud-agent-profile/import/testing';
import {
  extractSkillZip,
  parseSkillFrontmatter,
  type SkillZipFile,
} from '@/components/cloud-agent/profile-editor/skill-archive';

function zipFile(name: string, bytes: Uint8Array): SkillZipFile {
  return {
    name,
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
  };
}

describe('extractSkillZip', () => {
  test('rejects an oversized file before reading it', async () => {
    const file: SkillZipFile = {
      name: 'huge.zip',
      size: 5 * 1024 * 1024 + 1,
      arrayBuffer: async () => {
        throw new Error('must not read');
      },
    };
    await expect(extractSkillZip(file)).rejects.toThrow('Zip file is larger than 5 MB');
  });

  test('strips a sole wrapper directory named like a config category', async () => {
    const extracted = await extractSkillZip(
      zipFile(
        'deploy.zip',
        buildZip({
          'commands/SKILL.md': '---\nname: deploy\ndescription: Deploys.\n---\n# Deploy',
          'commands/scripts/run.sh': '#!/bin/sh\necho deploy',
        })
      )
    );

    expect(extracted.frontmatterName).toBe('deploy');
    expect(extracted.frontmatterDescription).toBe('Deploys.');
    expect(extracted.rawMarkdown).toContain('# Deploy');
    expect(extracted.files).toEqual({ 'scripts/run.sh': '#!/bin/sh\necho deploy' });
  });

  test('ignores AppleDouble companion entries instead of importing them', async () => {
    const extracted = await extractSkillZip(
      zipFile(
        'deploy.zip',
        buildZip({
          'deploy/SKILL.md': '---\nname: deploy\n---\n# Deploy',
          'deploy/._SKILL.md': 'junk',
          'deploy/._helper.txt': 'junk',
        })
      )
    );

    expect(extracted.fileCount).toBe(0);
    expect(extracted.files).toEqual({});
  });

  test('rejects an archive whose entry path was skipped', async () => {
    await expect(
      extractSkillZip(
        zipFile(
          'deploy.zip',
          buildZip({
            'deploy/SKILL.md': '---\nname: deploy\n---\n# Deploy',
            'deploy/../helper.txt': 'escape',
          })
        )
      )
    ).rejects.toThrow(/helper\.txt/);
  });

  test('rejects an archive with a non-text companion', async () => {
    await expect(
      extractSkillZip(
        zipFile(
          'deploy.zip',
          buildZip({
            'deploy/SKILL.md': '---\nname: deploy\n---\n# Deploy',
            'deploy/blob.bin': new Uint8Array([0xff, 0xfe, 0x00, 0x01]),
          })
        )
      )
    ).rejects.toThrow(/not valid UTF-8/);
  });

  test('rejects an archive without a root SKILL.md', async () => {
    await expect(
      extractSkillZip(zipFile('deploy.zip', buildZip({ 'deploy/helper.txt': 'x' })))
    ).rejects.toThrow(/SKILL\.md/);
  });

  test('rejects case-folded duplicate companion paths', async () => {
    await expect(
      extractSkillZip(
        zipFile(
          'deploy.zip',
          buildZip({
            'deploy/SKILL.md': '---\nname: deploy\n---\n# Deploy',
            'deploy/scripts/Run.sh': '#!/bin/sh\necho one',
            'deploy/scripts/run.sh': '#!/bin/sh\necho two',
          })
        )
      )
    ).rejects.toThrow(/duplicates another companion file/);
  });

  test('rejects companion paths containing ..', async () => {
    await expect(
      extractSkillZip(
        zipFile(
          'deploy.zip',
          buildZip({
            'deploy/SKILL.md': '---\nname: deploy\n---\n# Deploy',
            'deploy/notes/v1..v2.md': 'notes',
          })
        )
      )
    ).rejects.toThrow('Rejected file path "notes/v1..v2.md"');
  });

  test('parses +++ frontmatter and a closing delimiter at EOF', () => {
    expect(parseSkillFrontmatter('+++\nname: deploy\ndescription: Deploys\n+++')).toEqual({
      name: 'deploy',
      description: 'Deploys',
    });
    expect(parseSkillFrontmatter('---\nname: eof\n---')).toEqual({
      name: 'eof',
      description: undefined,
    });
  });

  test('validates and retains a companion path named __proto__', async () => {
    await expect(
      extractSkillZip(
        zipFile(
          'proto-over.zip',
          buildZip({
            'deploy/SKILL.md': '---\nname: deploy\n---\n# Deploy',
            'deploy/__proto__': 'x'.repeat(100_001),
          })
        )
      )
    ).rejects.toThrow('File "__proto__" exceeds 100000 characters');

    const extracted = await extractSkillZip(
      zipFile(
        'proto.zip',
        buildZip({
          'deploy/SKILL.md': '---\nname: deploy\n---\n# Deploy',
          'deploy/__proto__': 'payload',
        })
      )
    );
    expect(Object.prototype.hasOwnProperty.call(extracted.files, '__proto__')).toBe(true);
    expect(extracted.files['__proto__']).toBe('payload');
    expect(extracted.fileCount).toBe(1);
    expect(extracted.totalBytes).toBe('payload'.length);
  });

  test('measures companion content in characters, and the message says so', async () => {
    // 60000 CJK characters are 180000 UTF-8 bytes: accepted, because the limit
    // counts characters, and the copy must state the enforced unit.
    const multibyte = '漢'.repeat(60_000);
    const accepted = await extractSkillZip(
      zipFile('cjk.zip', buildZip({ 'SKILL.md': '# Big', 'notes.md': multibyte }))
    );
    expect(accepted.files['notes.md']).toBe(multibyte);

    await expect(
      extractSkillZip(
        zipFile('cjk-over.zip', buildZip({ 'SKILL.md': '# Big', 'notes.md': '漢'.repeat(100_001) }))
      )
    ).rejects.toThrow('File "notes.md" exceeds 100000 characters');
  });
});
