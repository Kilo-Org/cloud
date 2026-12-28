import { describe, expect, it, spyOn } from 'bun:test';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CLOUD_AGENT_RULES_DIRECTORY_SEGMENTS,
  CLOUD_AGENT_RULES_FILENAME,
  CLOUD_AGENT_RULES_INSTRUCTION_NAME,
} from '../../src/shared/cloud-agent-rules.js';
import { writeRuntimeInstructions } from './runtime-instructions.js';

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected operation to reject');
    },
    (error: unknown) => error
  );
}

describe('runtime instruction cleanup', () => {
  it('rejects symlinked instruction directories and files without touching targets', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-links-'));
    try {
      const outside = path.join(root, 'outside');
      const outsideFile = path.join(outside, 'keep.md');
      await fs.mkdir(outside);
      await fs.writeFile(outsideFile, 'Outside');

      const home = path.join(root, 'home');
      await fs.mkdir(home);
      await fs.symlink(outside, path.join(home, '.kilocode'));
      expect(
        await rejectionOf(writeRuntimeInstructions(home, [{ name: 'one', content: 'One' }]))
      ).toMatchObject({ code: 'ELOOP' });
      expect(await fs.readdir(outside)).toEqual(['keep.md']);

      const rulesHome = path.join(root, 'rules-home');
      await fs.mkdir(path.join(rulesHome, '.kilocode'), { recursive: true });
      await fs.symlink(outside, path.join(rulesHome, '.kilocode', 'rules'));
      expect(
        await rejectionOf(writeRuntimeInstructions(rulesHome, [{ name: 'one', content: 'One' }]))
      ).toMatchObject({ code: 'ELOOP' });
      expect(await fs.readdir(outside)).toEqual(['keep.md']);

      const fileHome = path.join(root, 'file-home');
      await fs.mkdir(path.join(fileHome, '.kilocode', 'rules'), { recursive: true });
      await fs.symlink(outsideFile, path.join(fileHome, '.kilocode', 'rules', 'linked.md'));
      expect(
        await rejectionOf(
          writeRuntimeInstructions(fileHome, [{ name: 'linked', content: 'Overwrite' }])
        )
      ).toMatchObject({ code: 'ELOOP' });
      expect(await fs.readFile(outsideFile, 'utf8')).toBe('Outside');

      const manifestHome = path.join(root, 'manifest-home');
      await fs.mkdir(path.join(manifestHome, '.kilocode', 'rules'), { recursive: true });
      await fs.symlink(
        outsideFile,
        path.join(manifestHome, '.kilocode', 'profile-instructions.json')
      );
      expect(
        await rejectionOf(
          writeRuntimeInstructions(manifestHome, [{ name: 'fresh', content: 'Fresh' }], {
            replaceExisting: true,
          })
        )
      ).toMatchObject({ code: 'ELOOP' });
      expect(await fs.readdir(path.join(manifestHome, '.kilocode', 'rules'))).toEqual([]);
      expect(await fs.readFile(outsideFile, 'utf8')).toBe('Outside');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a writable HOME without creating instruction files', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    try {
      await fs.chmod(home, 0o777);
      expect(
        await rejectionOf(writeRuntimeInstructions(home, [{ name: 'rule', content: 'Content' }]))
      ).toMatchObject({ code: 'EACCES' });
      expect(await fs.readdir(home)).toEqual([]);
    } finally {
      await fs.chmod(home, 0o700).catch(() => undefined);
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('does not truncate an untrusted rule file before rejecting it', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    const file = path.join(home, '.kilocode/rules/existing.md');
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'Keep existing content');
      await fs.chmod(file, 0o666);
      expect(
        await rejectionOf(
          writeRuntimeInstructions(home, [{ name: 'existing', content: 'Replacement' }])
        )
      ).toMatchObject({ code: 'EACCES' });
      expect(await fs.readFile(file, 'utf8')).toBe('Keep existing content');
    } finally {
      await fs.chmod(file, 0o600).catch(() => undefined);
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('restricts a new instruction file before writing its content', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    const file = path.join(home, '.kilocode/rules/rule.md');
    const writeError = new Error('write failed');
    let observedMode: number | undefined;
    const writeSpy = spyOn(fsSync, 'writeFileSync').mockImplementation(((fd: unknown) => {
      if (typeof fd === 'number') {
        observedMode = fsSync.fstatSync(fd).mode & 0o777;
      }
      throw writeError;
    }) as typeof fsSync.writeFileSync);
    try {
      expect(
        await rejectionOf(writeRuntimeInstructions(home, [{ name: 'rule', content: 'Content' }]))
      ).toBe(writeError);
      expect(observedMode).toBe(0o600);
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    } finally {
      writeSpy.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('truncates a shorter replacement rule', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    const file = path.join(home, '.kilocode/rules/rule.md');
    try {
      await writeRuntimeInstructions(home, [{ name: 'rule', content: 'Long original content' }]);
      await writeRuntimeInstructions(home, [{ name: 'rule', content: 'Short' }]);
      expect(await fs.readFile(file, 'utf8')).toBe('Short');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('still fails promptly when an enabled instruction cannot be written', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    try {
      await fs.mkdir(path.join(home, '.kilocode/rules/blocked.md'), { recursive: true });
      const error = await writeRuntimeInstructions(
        home,
        [{ name: 'blocked', content: 'Required rule' }],
        { replaceExisting: true }
      ).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(error).toMatchObject({ code: 'EISDIR' });
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it.each(['invalid JSON', '["../outside.md"]', '["cloud-agent.md"]'])(
    'ignores an invalid ownership manifest: %s',
    async manifest => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
      try {
        const rules = path.join(home, '.kilocode/rules');
        await fs.mkdir(rules, { recursive: true });
        await fs.writeFile(path.join(home, '.kilocode/profile-instructions.json'), manifest);
        await fs.writeFile(path.join(home, '.kilocode/outside.md'), 'Outside');
        await fs.writeFile(path.join(rules, 'cloud-agent.md'), 'Built-in');
        await writeRuntimeInstructions(home, undefined, { replaceExisting: true });
        expect(await fs.readFile(path.join(home, '.kilocode/outside.md'), 'utf8')).toBe('Outside');
        expect(await fs.readFile(path.join(rules, 'cloud-agent.md'), 'utf8')).toBe('Built-in');
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    }
  );

  it('cleans valid owned rules even when other manifest entries are invalid', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    const rules = path.join(home, '.kilocode/rules');
    try {
      await writeRuntimeInstructions(home, [
        { name: 'stale', content: 'Old' },
        { name: 'retained', content: 'Old' },
      ]);
      await fs.writeFile(
        path.join(home, '.kilocode/profile-instructions.json'),
        JSON.stringify(['stale.md', '../outside.md', 'cloud-agent.md', null, 42, 'retained.md'])
      );
      await fs.writeFile(path.join(home, '.kilocode/outside.md'), 'Outside');
      await fs.writeFile(path.join(rules, 'cloud-agent.md'), 'Built-in');
      await writeRuntimeInstructions(home, [{ name: 'retained', content: 'Updated' }], {
        replaceExisting: true,
      });
      expect((await fs.readdir(rules)).sort()).toEqual(['cloud-agent.md', 'retained.md']);
      expect(await fs.readFile(path.join(rules, 'retained.md'), 'utf8')).toBe('Updated');
      expect(await fs.readFile(path.join(home, '.kilocode/outside.md'), 'utf8')).toBe('Outside');
      expect(await fs.readFile(path.join(rules, 'cloud-agent.md'), 'utf8')).toBe('Built-in');
      expect(
        JSON.parse(
          await fs.readFile(path.join(home, '.kilocode/profile-instructions.json'), 'utf8')
        )
      ).toEqual(['retained.md']);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('preserves unowned legacy rules when a restored HOME has no manifest', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    const rules = path.join(home, '.kilocode/rules');
    try {
      await fs.mkdir(rules, { recursive: true });
      await fs.writeFile(path.join(rules, 'legacy-rule.md'), 'Ownership unknown');
      await writeRuntimeInstructions(home, [{ name: 'current-profile', content: 'Current' }], {
        replaceExisting: true,
      });
      await writeRuntimeInstructions(home, undefined, { replaceExisting: true });
      expect(await fs.readdir(rules)).toEqual(['legacy-rule.md']);
      expect(await fs.readFile(path.join(rules, 'legacy-rule.md'), 'utf8')).toBe(
        'Ownership unknown'
      );
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('never replaces the built-in rules file when an instruction bypasses profile validation', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    const rules = path.join(home, ...CLOUD_AGENT_RULES_DIRECTORY_SEGMENTS);
    const builtInRule = path.join(rules, CLOUD_AGENT_RULES_FILENAME);
    try {
      await fs.mkdir(rules, { recursive: true });
      await fs.writeFile(builtInRule, 'Built-in');
      await writeRuntimeInstructions(home, [
        { name: CLOUD_AGENT_RULES_INSTRUCTION_NAME, content: 'Replacement' },
      ]);
      expect(await fs.readFile(builtInRule, 'utf8')).toBe('Built-in');
      expect(await fs.readdir(rules)).toEqual([CLOUD_AGENT_RULES_FILENAME]);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('removes only previously materialized profile rules from a restored HOME', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    const rules = path.join(home, '.kilocode/rules');
    try {
      await fs.mkdir(rules, { recursive: true });
      await fs.writeFile(path.join(rules, 'setup-rule.md'), 'Keep setup rules');
      await fs.writeFile(path.join(rules, 'cloud-agent.md'), 'Keep built-in rules');
      await writeRuntimeInstructions(home, [{ name: 'old-profile', content: 'Old' }]);
      await fs.writeFile(path.join(rules, 'agent-rule.md'), 'Keep agent rules');
      await writeRuntimeInstructions(home, [{ name: 'new-profile', content: 'New' }], {
        replaceExisting: true,
      });
      expect((await fs.readdir(rules)).sort()).toEqual([
        'agent-rule.md',
        'cloud-agent.md',
        'new-profile.md',
        'setup-rule.md',
      ]);
      await writeRuntimeInstructions(home, undefined, { replaceExisting: true });
      expect((await fs.readdir(rules)).sort()).toEqual([
        'agent-rule.md',
        'cloud-agent.md',
        'setup-rule.md',
      ]);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('preserves directories and symlinks that replaced stale profile rules', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    const rules = path.join(home, '.kilocode/rules');
    try {
      await writeRuntimeInstructions(home, [
        { name: 'directory', content: 'Old' },
        { name: 'link', content: 'Old' },
      ]);
      await fs.rm(path.join(rules, 'directory.md'));
      await fs.mkdir(path.join(rules, 'directory.md'));
      await fs.writeFile(path.join(rules, 'directory.md/keep.txt'), 'Keep me');
      await fs.rm(path.join(rules, 'link.md'));
      await fs.symlink('directory.md/keep.txt', path.join(rules, 'link.md'));
      await writeRuntimeInstructions(home, undefined, { replaceExisting: true });
      expect(await fs.readFile(path.join(rules, 'directory.md/keep.txt'), 'utf8')).toBe('Keep me');
      expect((await fs.lstat(path.join(rules, 'link.md'))).isSymbolicLink()).toBe(true);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('tolerates a stale rule disappearing before cleanup', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    const file = path.join(home, '.kilocode/rules/stale.md');
    try {
      await writeRuntimeInstructions(home, [{ name: 'stale', content: 'Old' }]);
      await fs.rm(file);
      await writeRuntimeInstructions(home, undefined, { replaceExisting: true });
      expect(await fs.readdir(path.dirname(file))).toEqual([]);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('reports permission errors instead of ENOENT when creating instruction paths', async () => {
    if (typeof process.geteuid === 'function' && process.geteuid() === 0) return;
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-instructions-'));
    const rules = path.join(home, '.kilocode/rules');
    try {
      await fs.chmod(home, 0o500);
      expect(
        await rejectionOf(writeRuntimeInstructions(home, [{ name: 'rule', content: 'Content' }]))
      ).toMatchObject({ code: 'EACCES' });
      expect(await fs.readdir(home)).toEqual([]);
      await fs.chmod(home, 0o700);
      await fs.mkdir(rules, { recursive: true });
      await fs.chmod(rules, 0o500);
      expect(
        await rejectionOf(writeRuntimeInstructions(home, [{ name: 'rule', content: 'Content' }]))
      ).toMatchObject({ code: 'EACCES' });
      expect(await fs.readdir(rules)).toEqual([]);
    } finally {
      await fs.chmod(rules, 0o700).catch(() => undefined);
      await fs.chmod(home, 0o700).catch(() => undefined);
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
