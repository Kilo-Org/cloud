import { describe, it, expect } from '@jest/globals';
import {
  EXCLUDED_ARCHIVE_DIRECTORIES,
  EXCLUDED_ARCHIVE_METADATA_PATTERNS,
  EXCLUDED_ARCHIVE_ROOT_FILES,
} from '@kilocode/cloud-agent-profile/import';
import { detectConfigImportOs, getConfigImportCommands } from './config-import-commands';

describe('detectConfigImportOs', () => {
  it('detects desktop operating systems', () => {
    expect(detectConfigImportOs('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
    expect(detectConfigImportOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('macos');
    expect(detectConfigImportOs('Mozilla/5.0 (X11; Linux x86_64)')).toBe('linux');
  });

  it('returns null for mobile devices, which cannot run the commands', () => {
    expect(detectConfigImportOs('Mozilla/5.0 (Linux; Android 14; Pixel 8)')).toBeNull();
    expect(detectConfigImportOs('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)')).toBeNull();
  });
});

describe('getConfigImportCommands', () => {
  it('zips each source into its own archive in the home directory on Unix', () => {
    const [global, project] = getConfigImportCommands('macos');

    expect(global).toMatchObject({ id: 'global', displayPath: '~/.config/kilo' });
    expect(global.command).toMatch(
      /^\(cd "\$HOME\/\.config\/kilo" && zip -r -FS "\$HOME\/kilo-config\.zip" \. -x /
    );
    expect(global.command).not.toContain('-y');
    expect(project).toMatchObject({ id: 'project', displayPath: '.kilo' });
    expect(project.command).toContain(
      "if [ -L .kilo ]; then echo 'Refusing to archive symlinked .kilo directory.' >&2; false; else "
    );
    expect(project.command).toContain(
      '(cd .kilo && zip -r -y -FS "$HOME/kilo-project-config.zip" . -x '
    );
    expect(project.command).not.toContain('exit');
  });

  it('refuses a symlinked project root on Windows while leaving global configs unchanged', () => {
    const [global, project] = getConfigImportCommands('windows');

    expect(global.command).not.toContain('ReparsePoint');
    expect(global.command).toContain('tar.exe -a -cf "$HOME\\kilo-config.zip"');
    expect(project.command).toContain(
      'if (-not ((Get-Item -LiteralPath ".kilo" -Force).Attributes -band [IO.FileAttributes]::ReparsePoint))'
    );
    expect(project.command).toContain('tar.exe -a -cf "$HOME\\kilo-project-config.zip"');
  });

  it('excludes shared archive directories, metadata, and root files from Unix zip commands', () => {
    expect(EXCLUDED_ARCHIVE_DIRECTORIES).toEqual(['node_modules', '.git', '__MACOSX']);
    expect(EXCLUDED_ARCHIVE_METADATA_PATTERNS).toContain('._*');
    expect(EXCLUDED_ARCHIVE_ROOT_FILES).toContain('tui.json');
    const [global] = getConfigImportCommands('linux');

    expect(global.command).toContain(
      "-x 'node_modules/*' '*/node_modules/*' '.git/*' '*/.git/*' '__MACOSX/*' '*/__MACOSX/*' '.DS_Store' '*/.DS_Store' '._*' '*/._*' 'Thumbs.db' '*/Thumbs.db' 'desktop.ini' '*/desktop.ini' 'package.json' 'package-lock.json' 'pnpm-lock.yaml' 'yarn.lock' 'bun.lock' 'bun.lockb' 'tui.json' 'tui.jsonc' '.argus-kilo-integration.lock' '.bash-permission-migrated'"
    );
  });

  it('uses tar.exe with root-anchored exclusions on Windows', () => {
    const [global] = getConfigImportCommands('windows');

    expect(global.command).toContain('tar.exe -a -cf "$HOME\\kilo-config.zip"');
    expect(global.command).toContain(
      "--exclude 'node_modules' --exclude '.git' --exclude '__MACOSX' --exclude '.DS_Store' --exclude '._*' --exclude 'Thumbs.db' --exclude 'desktop.ini' --exclude '^package.json' --exclude '^package-lock.json' --exclude '^pnpm-lock.yaml' --exclude '^yarn.lock' --exclude '^bun.lock' --exclude '^bun.lockb' --exclude '^tui.json' --exclude '^tui.jsonc' --exclude '^.argus-kilo-integration.lock' --exclude '^.bash-permission-migrated'"
    );
    expect(global.command).toContain('-C "$HOME\\.config\\kilo" .');
  });
});
