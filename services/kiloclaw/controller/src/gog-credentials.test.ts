import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as GogCredentialsModule from './gog-credentials';
import { isGogArchivePath, writeGogCredentials } from './gog-credentials';

function mockPatchDeps(fileContent?: string) {
  return {
    readFileSync: vi.fn().mockReturnValue(fileContent ?? '{}'),
    writeFileSync: vi.fn(),
    existsSync: vi.fn().mockReturnValue(fileContent !== undefined),
  };
}

describe('writeGogCredentials', () => {
  let root: string;
  let source: string;
  let configDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gog-credentials-'));
    source = path.join(root, 'source');
    configDir = path.join(root, 'config', 'gogcli');
    fs.mkdirSync(path.join(source, 'gogcli'), { recursive: true });
    fs.writeFileSync(path.join(source, 'gogcli', 'credentials.json'), '{}');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'old-state.json'), 'old');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function archiveEnv(...entries: string[]) {
    return {
      KILOCLAW_GOG_CONFIG_TARBALL: execFileSync('tar', [
        'czf',
        '-',
        '-C',
        source,
        ...entries,
      ]).toString('base64'),
      KILOCLAW_GOOGLE_ACCOUNT_EMAIL: 'user@example.test',
    };
  }

  it('replaces only the gog config and patches watch state after extracting', () => {
    const statePath = 'state/gmail-watch/user_example_test.json';
    fs.mkdirSync(path.join(source, 'gogcli', path.dirname(statePath)), { recursive: true });
    fs.writeFileSync(path.join(source, 'gogcli', statePath), '{"historyId":"1"}');
    const siblingPath = path.join(path.dirname(configDir), 'sibling');
    fs.writeFileSync(siblingPath, 'unchanged');
    const env: Record<string, string | undefined> = {
      ...archiveEnv('gogcli'),
      KILOCLAW_GMAIL_LAST_HISTORY_ID: '12345',
    };

    expect(writeGogCredentials(env, configDir)).toBe(true);
    expect(fs.readdirSync(configDir).sort()).toEqual(['credentials.json', 'state']);
    expect(fs.readFileSync(path.join(configDir, statePath), 'utf8')).toContain('12345');
    expect(fs.readFileSync(siblingPath, 'utf8')).toBe('unchanged');
    expect(env.GOG_KEYRING_BACKEND).toBe('file');
    expect(env.GOG_KEYRING_PASSWORD).toBe('kiloclaw');
    expect(env.GOG_ACCOUNT).toBe('user@example.test');
  });

  it('removes stale config and clears the gog environment when disconnected', () => {
    const env = {
      GOG_KEYRING_BACKEND: 'file',
      GOG_KEYRING_PASSWORD: 'kiloclaw',
      GOG_ACCOUNT: 'user@example.test',
    };
    expect(writeGogCredentials(env, configDir)).toBe(false);
    expect(fs.existsSync(configDir)).toBe(false);
    expect(env).toEqual({});
  });

  it.each(['/gogcli/file', 'gogcli/../sibling', 'gogcli-other/file'])(
    'rejects archive path %s before extraction',
    entry => {
      expect(isGogArchivePath(entry)).toBe(false);
    }
  );

  it('rejects sibling files and preserves the existing config', () => {
    fs.writeFileSync(path.join(source, 'sibling'), 'outside gog config');
    const env = archiveEnv('gogcli', 'sibling');
    expect(() => writeGogCredentials(env, configDir)).toThrow('Invalid gog archive paths');
    expect(fs.readdirSync(path.dirname(configDir))).toEqual(['gogcli']);
    expect(fs.readFileSync(path.join(configDir, 'old-state.json'), 'utf8')).toBe('old');
  });

  it.each(['symlink', 'hardlink'])('rejects a %s in the archive', type => {
    const file = path.join(source, 'gogcli', 'credentials.json');
    const link = path.join(source, 'gogcli', 'alias');
    if (type === 'symlink') fs.symlinkSync('credentials.json', link);
    else fs.linkSync(file, link);

    expect(() => writeGogCredentials(archiveEnv('gogcli'), configDir)).toThrow(
      'Unsupported gog config entry type'
    );
    expect(fs.readdirSync(path.dirname(configDir))).toEqual(['gogcli']);
    expect(fs.readdirSync(configDir)).toEqual(['old-state.json']);
  });
});

describe('sanitizeAccountForPath', () => {
  let sanitizeAccountForPath: typeof GogCredentialsModule.sanitizeAccountForPath;

  beforeEach(async () => {
    vi.resetModules();
    const mod = await import('./gog-credentials');
    sanitizeAccountForPath = mod.sanitizeAccountForPath;
  });

  it('sanitizes a normal gmail address', () => {
    expect(sanitizeAccountForPath('igor.kiloclaw@gmail.com')).toBe('igor_kiloclaw_gmail_com');
  });

  it('lowercases the input', () => {
    expect(sanitizeAccountForPath('User@Gmail.COM')).toBe('user_gmail_com');
  });

  it('returns "unknown" for empty string', () => {
    expect(sanitizeAccountForPath('')).toBe('unknown');
  });
});

describe('patchGogHistoryId', () => {
  let patchGogHistoryId: typeof GogCredentialsModule.patchGogHistoryId;

  beforeEach(async () => {
    vi.resetModules();
    const mod = await import('./gog-credentials');
    patchGogHistoryId = mod.patchGogHistoryId;
  });

  it('patches historyId when env var value is greater than file value', () => {
    const stateContent = JSON.stringify({ historyId: '100', someOtherField: 'preserved' });
    const deps = mockPatchDeps(stateContent);

    patchGogHistoryId({
      account: 'user@gmail.com',
      historyId: '200',
      configDir: '/fake/config',
      deps,
    });

    expect(deps.writeFileSync).toHaveBeenCalledOnce();
    const writtenContent = JSON.parse(deps.writeFileSync.mock.calls[0][1] as string);
    expect(writtenContent.historyId).toBe('200');
    expect(writtenContent.someOtherField).toBe('preserved');
  });

  it('does NOT patch when file value is greater than env var', () => {
    const stateContent = JSON.stringify({ historyId: '500' });
    const deps = mockPatchDeps(stateContent);

    patchGogHistoryId({
      account: 'user@gmail.com',
      historyId: '200',
      configDir: '/fake/config',
      deps,
    });

    expect(deps.writeFileSync).not.toHaveBeenCalled();
  });

  it('does NOT patch when values are equal', () => {
    const stateContent = JSON.stringify({ historyId: '200' });
    const deps = mockPatchDeps(stateContent);

    patchGogHistoryId({
      account: 'user@gmail.com',
      historyId: '200',
      configDir: '/fake/config',
      deps,
    });

    expect(deps.writeFileSync).not.toHaveBeenCalled();
  });

  it('skips if state file does not exist', () => {
    const deps = {
      readFileSync: vi.fn(),
      writeFileSync: vi.fn(),
      existsSync: vi.fn().mockReturnValue(false),
    };

    expect(() => {
      patchGogHistoryId({
        account: 'user@gmail.com',
        historyId: '200',
        configDir: '/fake/config',
        deps,
      });
    }).not.toThrow();

    expect(deps.readFileSync).not.toHaveBeenCalled();
    expect(deps.writeFileSync).not.toHaveBeenCalled();
  });

  it('skips gracefully on non-numeric historyId in file', () => {
    const stateContent = JSON.stringify({ historyId: 'not-a-number' });
    const deps = mockPatchDeps(stateContent);

    expect(() => {
      patchGogHistoryId({
        account: 'user@gmail.com',
        historyId: '200',
        configDir: '/fake/config',
        deps,
      });
    }).not.toThrow();

    expect(deps.writeFileSync).not.toHaveBeenCalled();
  });

  it('skips gracefully on invalid JSON', () => {
    const deps = {
      readFileSync: vi.fn().mockReturnValue('not valid json {{{'),
      writeFileSync: vi.fn(),
      existsSync: vi.fn().mockReturnValue(true),
    };

    expect(() => {
      patchGogHistoryId({
        account: 'user@gmail.com',
        historyId: '200',
        configDir: '/fake/config',
        deps,
      });
    }).not.toThrow();

    expect(deps.writeFileSync).not.toHaveBeenCalled();
  });
});
