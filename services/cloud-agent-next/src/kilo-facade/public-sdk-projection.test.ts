import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRIVATE_WORKSPACE_PROJECTOR_CACHE_MAX_ENTRIES,
  PRIVATE_WORKSPACE_PROJECTOR_CACHE_MAX_INPUT_CHARS,
  PRIVATE_WORKSPACE_PROJECTOR_CACHE_TTL_MS,
  PUBLIC_SHARED_WORKSPACE_DIRECTORY,
  createPrivateWorkspaceTextProjector,
  createPublicShareTextProjector,
  getPrivateWorkspaceProjectorCacheStats,
  invalidatePrivateWorkspaceTextProjectorCache,
  projectKnownCloudAgentPath,
  projectPrivateWorktreePaths,
  projectPublicSharedSnapshot,
} from '@kilocode/session-ingest-contracts';
import type { KiloSdkStoredMessage } from '../session-ingest-binding.js';

import {
  projectPublicMessageInfo,
  projectPublicPart,
  projectPublicStoredMessage,
  projectPublicStructuredPaths,
} from './public-sdk-projection';

const kiloSessionId = 'ses_12345678901234567890123456';

describe('projectPublicStructuredPaths', () => {
  it.each(['directory', 'cwd', 'root', 'workdir', 'file_path', 'absolutePath', 'movePath'])(
    'preserves the known workspace suffix for %s, not an unknown absolute path',
    key => {
      const directory = `/cloud-agent/sessions/${kiloSessionId}`;
      expect(
        projectPublicStructuredPaths({ input: { [key]: '/workspace/app/src' } }, kiloSessionId)
      ).toEqual({ input: { [key]: `${directory}/src` } });
      expect(
        projectPublicStructuredPaths({ input: { [key]: '/private/src' } }, kiloSessionId)
      ).toEqual({ input: { [key]: directory } });
    }
  );

  it('redacts only structured local file URI fields without touching text, external URLs or data URLs', () => {
    const value = {
      uri: 'file:///workspace/private/resource.txt',
      metadata: {
        url: 'FILE:///workspace/private/attachment.txt',
        resources: [{ uri: 'file://localhost/workspace/private/resource.txt' }],
        external: { uri: 'https://example.com/resource', url: 'http://example.com/attachment' },
        embedded: { uri: 'data:text/plain,safe', url: 'data:text/plain,safe' },
      },
      text: 'Keep file:///workspace/private/resource.txt',
      output: 'Read file:///workspace/private/attachment.txt',
      input: { content: 'User file:///workspace/private/resource.txt' },
    };
    const original = structuredClone(value);
    expect(projectPublicStructuredPaths(value, kiloSessionId)).toEqual({
      ...value,
      uri: '',
      metadata: {
        ...value.metadata,
        url: '',
        resources: [{ uri: '' }],
      },
    });
    expect(value).toEqual(original);
  });
  it('projects structured diff objects inside SDK files arrays', () => {
    const publicDirectory = `/cloud-agent/sessions/${kiloSessionId}`;
    expect(
      projectPublicStructuredPaths(
        {
          files: [
            {
              path: '/workspace/app/a.ts',
              status: 'modified',
              patch:
                '--- /workspace/app/a.ts\n+++ /workspace/app/a.ts\n@@ -1 +1 @@\n+Keep /workspace/app/user-text',
            },
          ],
        },
        kiloSessionId
      )
    ).toEqual({
      files: [
        {
          path: `${publicDirectory}/a.ts`,
          status: 'modified',
          patch: `--- ${publicDirectory}/a.ts\n+++ ${publicDirectory}/a.ts\n@@ -1 +1 @@\n+Keep /workspace/app/user-text`,
        },
      ],
    });
  });
  it('preserves CRLF diff headers and hunk contents', () => {
    const publicDirectory = `/cloud-agent/sessions/${kiloSessionId}`;
    expect(
      projectPublicStructuredPaths(
        {
          patch:
            '--- /workspace/app/a.ts\t2026-10-19\r\n+++ /workspace/app/a.ts\r\n@@ -1 +1 @@\r\n+/workspace/app/user-text\r\n',
        },
        kiloSessionId
      )
    ).toEqual({
      patch: `--- ${publicDirectory}/a.ts\t2026-10-19\r\n+++ ${publicDirectory}/a.ts\r\n@@ -1 +1 @@\r\n+/workspace/app/user-text\r\n`,
    });
  });
  it.each([
    '/workspace/app',
    '/workspace/private/worktrees/worktree_12345678-1234-4234-8234-123456789abc',
  ])(
    'projects structured paths from the actual root %s without masking arbitrary text',
    privateDirectory => {
      const publicDirectory = `/cloud-agent/sessions/${kiloSessionId}`;
      const text = `Read ${privateDirectory}/file.txt`;
      const value = {
        info: { role: 'assistant', path: { cwd: privateDirectory, root: privateDirectory } },
        nested: {
          filepath: `${privateDirectory}/file.txt`,
          filePath: `${privateDirectory}/nested.txt`,
          file: 'relative.ts',
          files: [`${privateDirectory}/file.txt`, 'src/a.ts'],
          text,
          output: text,
          title: text,
        },
        input: { content: text },
        directory: privateDirectory,
      };
      const original = structuredClone(value);
      expect(projectPublicStructuredPaths(value, kiloSessionId)).toEqual({
        ...value,
        info: { role: 'assistant', path: { cwd: publicDirectory, root: publicDirectory } },
        nested: {
          ...value.nested,
          filepath: `${publicDirectory}/file.txt`,
          filePath: `${publicDirectory}/nested.txt`,
          files: [`${publicDirectory}/file.txt`, 'src/a.ts'],
        },
        directory: publicDirectory,
      });
      expect(value).toEqual(original);
    }
  );

  it('normalizes git headers, timestamps, quotes, renames and multiple files without modifying hunk contents', () => {
    const publicDirectory = `/cloud-agent/sessions/${kiloSessionId}`;
    const patch = [
      'diff --git a//workspace/app/a.ts b//workspace/app/a.ts',
      '--- /dev/null',
      '+++ /workspace/app/a.ts\t2026-10-19',
      '@@ -0,0 +1,2 @@',
      '+Keep /workspace/app/a.ts',
      '+++ /workspace/app/this-is-added-content.ts',
      'diff --git "a//workspace/app/file name.ts" "b//workspace/app/new name.ts"',
      'rename from /workspace/app/file name.ts',
      'rename to /workspace/app/new name.ts',
      '--- "a//workspace/app/file name.ts"',
      '+++ "b//workspace/app/new name.ts"',
      '@@ -1 +1 @@',
      '-old /workspace/app/file name.ts',
      '+new /workspace/app/new name.ts',
      '',
    ].join('\n');
    const expected = [
      `diff --git a/${publicDirectory}/a.ts b/${publicDirectory}/a.ts`,
      '--- /dev/null',
      `+++ ${publicDirectory}/a.ts\t2026-10-19`,
      '@@ -0,0 +1,2 @@',
      '+Keep /workspace/app/a.ts',
      '+++ /workspace/app/this-is-added-content.ts',
      `diff --git "a/${publicDirectory}/file name.ts" "b/${publicDirectory}/new name.ts"`,
      `rename from ${publicDirectory}/file name.ts`,
      `rename to ${publicDirectory}/new name.ts`,
      `--- "a/${publicDirectory}/file name.ts"`,
      `+++ "b/${publicDirectory}/new name.ts"`,
      '@@ -1 +1 @@',
      '-old /workspace/app/file name.ts',
      '+new /workspace/app/new name.ts',
      '',
    ].join('\n');
    expect(
      projectPublicStructuredPaths(
        { directory: '/workspace/app', metadata: { diff: patch, filediff: { patch } } },
        kiloSessionId
      )
    ).toEqual({
      directory: publicDirectory,
      metadata: { diff: expected, filediff: { patch: expected } },
    });
  });

  it('normalizes unknown absolute structured paths but preserves relative paths, public paths and user text', () => {
    const publicDirectory = `/cloud-agent/sessions/${kiloSessionId}`;
    const value = {
      filepath: '/unknown/private/a.ts',
      file: 'C:\\private\\a.ts',
      root: '\\\\private\\share',
      files: ['src/a.ts', '/private/a.ts', `${publicDirectory}/a.ts`],
      metadata: {
        patch: '--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-/private/a.ts\n+/private/b.ts',
      },
      text: '/workspace/app/a.ts',
    };
    expect(projectPublicStructuredPaths(value, kiloSessionId)).toEqual({
      ...value,
      filepath: publicDirectory,
      file: publicDirectory,
      root: publicDirectory,
      files: ['src/a.ts', publicDirectory, `${publicDirectory}/a.ts`],
    });
  });
});

describe('projectKnownCloudAgentPath', () => {
  const directory = `/cloud-agent/sessions/${kiloSessionId}`;

  it.each([
    '/workspace/app',
    '/workspace/app/sessions/ses_abc',
    '/workspace/app/worktrees/worktree_abc',
    '/workspace/user-1/worktrees/worktree_9b1deb4d',
    '/workspace/org-1/user-1/worktrees/worktree_9b1deb4d',
    '/workspace/user-1/sessions/ses_abc',
    '/workspace/org-1/user-1/sessions/sess_abc',
    '/workspace/user-1/sessions/agent_abc',
    '/workspace/user-1/sessions/workspace_abc',
  ])('preserves repo-relative suffixes without root metadata for %s', root => {
    expect(projectKnownCloudAgentPath(root, directory)).toBe(directory);
    expect(projectKnownCloudAgentPath(`${root}/src/nested/a.ts`, directory)).toBe(
      `${directory}/src/nested/a.ts`
    );
  });

  it.each([
    '/workspace/application/src/a.ts',
    '/workspace/user-1/worktrees/not-a-generated-id/src/a.ts',
    '/workspace/user-1/sessions/ses_/src/a.ts',
    '/private/workspace/user-1/worktrees/worktree_abc/src/a.ts',
    '/workspace/app/../private/a.ts',
    'Read /workspace/app/src/a.ts',
    'src/a.ts',
    'C:\\private\\a.ts',
  ])('does not infer a workspace from %s', path => {
    expect(projectKnownCloudAgentPath(path, directory)).toBeUndefined();
  });
});

const generatedUuid = (index: number) =>
  `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;

describe('projectPrivateWorktreePaths', () => {
  const privateDirectory =
    '/workspace/private/worktrees/worktree_12345678-1234-4234-8234-123456789abc';
  const publicDirectory = `/cloud-agent/sessions/${kiloSessionId}`;
  const value = {
    text: `Read ${privateDirectory}/file.txt`,
    nested: [null, 1, true, { output: `Created ${privateDirectory}/other.txt` }],
    relative: 'src/file.txt',
  };

  it.each([
    { directory: privateDirectory },
    { role: 'assistant', path: { cwd: privateDirectory, root: privateDirectory } },
  ])('projects validated metadata directories recursively without mutating input: %j', info => {
    const original = structuredClone(value);
    const projected = projectPrivateWorktreePaths(value, [info], publicDirectory);

    expect(projected).toEqual({
      text: `Read ${publicDirectory}/file.txt`,
      nested: [null, 1, true, { output: `Created ${publicDirectory}/other.txt` }],
      relative: 'src/file.txt',
    });
    expect(value).toEqual(original);
  });

  it.each([
    ['a repeated separator', '/private/', '//private/', 'file.txt'],
    ['a dot segment', '/private/', '/./private/', 'file.txt'],
    ['a parent segment', '/private/', '/other/../private/', 'file.txt'],
  ])('projects a directory spelled with %s', (_name, canonical, spelled, file) => {
    const text = `Read file://${privateDirectory.replace(canonical, spelled)}/${file} now`;
    expect(
      projectPrivateWorktreePaths({ text }, [{ directory: privateDirectory }], publicDirectory)
    ).toEqual({ text: `Read file://${publicDirectory}/${file} now` });
  });

  it('projects a URI-encoded directory', () => {
    const text = `?path=${encodeURIComponent(`${privateDirectory}/file.txt`)}`;
    expect(
      projectPrivateWorktreePaths({ text }, [{ directory: privateDirectory }], publicDirectory)
    ).toEqual({ text: `?path=${encodeURIComponent(`${publicDirectory}/file.txt`)}` });
  });

  it.each([
    ['a repeated separator', '%2F%2Fprivate%2F'],
    ['a dot segment', '%2F.%2Fprivate%2F'],
    ['a parent segment', '%2Fother%2F..%2Fprivate%2F'],
    ['encoded dots', '%2Fother%2F%2E%2E%2Fprivate%2F'],
    ['lower-case escapes', '%2fother%2f%2e%2e%2fprivate%2f'],
  ])('projects a URI-encoded directory spelled with %s', (_name, spelled) => {
    const encoded = encodeURIComponent(`${privateDirectory}/a b.txt`);
    const text = `?path=${encoded.replace('%2Fprivate%2F', spelled)}&next=/x//y`;
    expect(
      projectPrivateWorktreePaths({ text }, [{ directory: privateDirectory }], publicDirectory)
    ).toEqual({ text: `?path=${encodeURIComponent(`${publicDirectory}/a b.txt`)}&next=/x//y` });
  });

  it('projects a directory that mixes plain and URI-encoded separators', () => {
    const text = `Read ${privateDirectory.replace('/private/', '%2F..%2Fworkspace/private%2F')}/a.ts`;
    expect(
      projectPrivateWorktreePaths({ text }, [{ directory: privateDirectory }], publicDirectory)
    ).toEqual({ text: `Read ${publicDirectory}/a.ts` });
  });

  it.each(['%FF', '%C3%28', '%C0%AF', '%ED%A0%80', '%E2%82', '%F0%9F%98'])(
    'keeps malformed percent run %s verbatim beside a projected directory',
    run => {
      const encodedSeparatorPath = privateDirectory.replace(
        '/private/',
        '%2F..%2Fworkspace/private%2F'
      );
      const text = `Read ${encodedSeparatorPath}/${run}/a.ts`;
      expect(
        projectPrivateWorktreePaths({ text }, [{ directory: privateDirectory }], publicDirectory)
      ).toEqual({ text: `Read ${publicDirectory}/${run}/a.ts` });
    }
  );

  it('decodes valid escapes next to a malformed percent byte without throwing', () => {
    const encodedSeparatorPath = privateDirectory.replace(
      '/private/',
      '%2F..%2Fworkspace/private%2F'
    );
    const text = `Read ${encodedSeparatorPath}/%FF%2Fa.ts`;
    expect(
      projectPrivateWorktreePaths({ text }, [{ directory: privateDirectory }], publicDirectory)
    ).toEqual({ text: `Read ${publicDirectory}/%FF/a.ts` });
  });

  it('decodes valid multi-byte escapes beside a mixed encoded directory', () => {
    const encodedSeparatorPath = privateDirectory.replace(
      '/private/',
      '%2F..%2Fworkspace/private%2F'
    );
    const suffix = '/caf%C3%A9%E2%82%AC%F0%9F%98%80.txt';
    const text = `Read ${encodedSeparatorPath}${suffix}`;
    expect(
      projectPrivateWorktreePaths({ text }, [{ directory: privateDirectory }], publicDirectory)
    ).toEqual({ text: `Read ${publicDirectory}${suffix}` });
  });

  it.each(['worktree%5F', '%77orktree%5F'])(
    'projects a directory whose worktree prefix is encoded as %s',
    encodedPrefix => {
      const spelled = privateDirectory.replace('worktree_', encodedPrefix);
      const text = `Read ${spelled}/file.txt`;
      expect(
        projectPrivateWorktreePaths({ text }, [{ directory: privateDirectory }], publicDirectory)
      ).toEqual({ text: `Read ${publicDirectory}/file.txt` });
    }
  );

  it('projects a fully URI-encoded directory with an encoded worktree prefix', () => {
    const encoded = encodeURIComponent(`${privateDirectory}/file.txt`).replace(
      'worktree_',
      '%77orktree%5F'
    );
    const text = `Read ${encoded}`;
    expect(
      projectPrivateWorktreePaths({ text }, [{ directory: privateDirectory }], publicDirectory)
    ).toEqual({ text: `Read ${encodeURIComponent(`${publicDirectory}/file.txt`)}` });
  });

  it('leaves another URI-encoded worktree unchanged', () => {
    const value = {
      text: `?path=%2Fworkspace%2F%2Fother%2Fworktrees%2Fworktree_${generatedUuid(9)}%2Fa.ts`,
    };
    expect(
      projectPrivateWorktreePaths(value, [{ directory: privateDirectory }], publicDirectory)
    ).toEqual(value);
  });

  it('projects object keys in order and keeps every value when names collide', () => {
    const projected = projectPrivateWorktreePaths(
      {
        files: {
          [`${privateDirectory}/a.ts`]: 1,
          [`${publicDirectory}/a.ts`]: 2,
          [`${privateDirectory.toUpperCase()}/a.ts`]: 3,
          other: 4,
        },
      },
      [{ directory: privateDirectory }],
      publicDirectory
    );
    expect(Object.entries(projected.files)).toEqual([
      [`${publicDirectory}/a.ts#2`, 1],
      [`${publicDirectory}/a.ts`, 2],
      [`${publicDirectory}/a.ts#3`, 3],
      ['other', 4],
    ]);
  });

  it('leaves another worktree spelled with extra separators unchanged', () => {
    const value = { text: `Read /workspace//other/worktrees/worktree_${generatedUuid(9)}/a.ts` };
    expect(
      projectPrivateWorktreePaths(value, [{ directory: privateDirectory }], publicDirectory)
    ).toEqual(value);
  });

  it('projects string occurrences with different letter casing', () => {
    const mixedCase = privateDirectory
      .split('')
      .map((char, index) => (index % 2 === 0 ? char.toUpperCase() : char.toLowerCase()))
      .join('');
    const value = {
      text: `Read ${mixedCase}/file.txt`,
      nested: [null, 1, true, { output: `Created ${mixedCase}/other.txt` }],
    };

    const projected = projectPrivateWorktreePaths(
      value,
      [{ directory: privateDirectory }],
      publicDirectory
    );

    expect(projected).toEqual({
      text: `Read ${publicDirectory}/file.txt`,
      nested: [null, 1, true, { output: `Created ${publicDirectory}/other.txt` }],
    });
  });

  it.each([
    null,
    { directory: '/' },
    { directory: '/legacy/checkout' },
    { directory: `${privateDirectory}/file.txt` },
    { directory: `User mentioned ${privateDirectory}` },
    { role: 'user', path: { cwd: privateDirectory } },
    { role: 'assistant', text: privateDirectory },
    { role: 'assistant', path: privateDirectory },
  ])('does not infer a checkout from invalid metadata or free text: %j', info => {
    expect(projectPrivateWorktreePaths(value, [info], publicDirectory)).toEqual(value);
  });

  it('projects 64 collected directories across a nested value', () => {
    const directories = Array.from(
      { length: 64 },
      (_, index) => `/workspace/agent-${index}/worktrees/worktree_${generatedUuid(index)}`
    );
    const metadata = [
      ...directories.map(directory => ({ directory })),
      { role: 'assistant', path: { cwd: directories[0], root: directories[1] } },
      { role: 'assistant', path: { cwd: directories[2], root: directories[3] } },
    ];
    const manyDirectories = {
      first: `Read ${directories[0]}/file.txt`,
      mixedCase: `Read ${directories[7].toUpperCase()}/file.txt`,
      nested: { output: `Created ${directories[1]}/other.txt` },
      list: directories.slice(2).map(directory => `${directory}/src/file.ts`),
    };

    const projected = projectPrivateWorktreePaths(manyDirectories, metadata, publicDirectory);

    expect(projected).toEqual({
      first: `Read ${publicDirectory}/file.txt`,
      mixedCase: `Read ${publicDirectory}/file.txt`,
      nested: { output: `Created ${publicDirectory}/other.txt` },
      list: directories.slice(2).map(() => `${publicDirectory}/src/file.ts`),
    });
    expect(JSON.stringify(projected)).not.toContain('worktrees/worktree_');
  });

  it('projects a nested private directory to the public directory', () => {
    const outer = `/workspace/agent/worktrees/worktree_${generatedUuid(0)}`;
    const inner = `${outer}/sub/worktrees/worktree_${generatedUuid(1)}`;
    const nested = {
      file: `${inner}/file.txt`,
      source: `${outer}/src/file.ts`,
    };

    const projected = projectPrivateWorktreePaths(
      nested,
      [{ directory: outer }, { directory: inner }],
      publicDirectory
    );

    expect(projected).toEqual({
      file: `${publicDirectory}/file.txt`,
      source: `${publicDirectory}/src/file.ts`,
    });
    expect(JSON.stringify(projected)).not.toContain('worktrees/worktree_');
  });

  it.each([
    [
      'org code-review session',
      '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/bot-code-review-33c8c114-791f-463c-9f7f-fe74b284cfcf/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e',
    ],
    [
      'org shared session',
      '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/oauth-google-1234/sessions/workspace_420ae020-e3c4-4e67-878b-66672c3d997e',
    ],
    ['personal session', '/workspace/oauth-google-1234/sessions/ses_1234567890abcdef'],
    [
      'org worktree',
      `/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/oauth-google-1234/worktrees/worktree_${generatedUuid(4)}`,
    ],
    ['personal worktree', `/workspace/oauth-google-1234/worktrees/worktree_${generatedUuid(5)}`],
  ])(
    'projects %s directory across metadata, plain, encoded, and non-canonical strings',
    (_kind, dir) => {
      const encoded = encodeURIComponent(`${dir}/src/a b.ts`);
      const nonCanonical = dir.replace('/workspace/', '/workspace//other/../');
      const mixedCase = dir.toUpperCase();
      const input = {
        info: { directory: dir },
        messages: [
          {
            info: { role: 'assistant', path: { cwd: dir, root: dir } },
            parts: [
              { text: `Read ${dir}/src/a.ts` },
              { text: `Mixed ${mixedCase}/src/b.ts` },
              { text: `Non-canonical ${nonCanonical}/src/c.ts` },
              { text: `?path=${encoded}` },
            ],
          },
        ],
      };

      const projected = projectPublicSharedSnapshot(input);

      expect(projected.info.directory).toBe(PUBLIC_SHARED_WORKSPACE_DIRECTORY);
      expect(projected.messages[0]?.info.path).toEqual({
        cwd: PUBLIC_SHARED_WORKSPACE_DIRECTORY,
        root: PUBLIC_SHARED_WORKSPACE_DIRECTORY,
      });
      expect(projected.messages[0]?.parts).toEqual([
        { text: `Read ${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/src/a.ts` },
        { text: `Mixed ${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/src/b.ts` },
        { text: `Non-canonical ${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/src/c.ts` },
        { text: `?path=${encodeURIComponent(`${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/src/a b.ts`)}` },
      ]);
      const serialized = JSON.stringify(projected);
      expect(serialized).not.toContain('33c8c114-791f-463c-9f7f-fe74b284cfcf');
      expect(serialized).not.toContain('oauth-google-1234');
      expect(serialized).not.toContain('bot-code-review-');
    }
  );

  it('keeps isolated /workspace/app directory untouched and projects extraMetadata when info has no directory', () => {
    const isolated = {
      info: { directory: '/workspace/app' },
      messages: [
        {
          info: { role: 'assistant', path: { cwd: '/workspace/app', root: '/workspace/app' } },
          parts: [
            { text: 'Check /workspace/app/sessions/ses_fixture/a.ts' },
            { text: 'Local /Users/alice/workspace/proj/sessions/ses_123/a.ts' },
            {
              text: 'Local /Users/alice/workspace/proj/sessions/420ae020-e3c4-4e67-878b-66672c3d997e.json',
            },
            {
              text: 'Local /Users/alice/workspace/proj/sessions/workspace_420ae020-e3c4-4e67-878b-66672c3d997e/src/a.ts',
            },
            {
              text: 'Local /mnt/workspace/proj/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e/a.ts',
            },
            {
              text: 'Win C:/Users/alice/workspace/proj/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e/a.ts',
            },
            {
              text: 'Space /Users/alice/My Project/workspace/proj/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e/a.ts',
            },
            {
              text: 'Unicode /Users/İgor/workspace/proj/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e/a.ts',
            },
            {
              text: 'FileURI file:///Users/alice/workspace/proj/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e/a.ts',
            },
            { text: 'Local /home/bob/workspace/kilo/worktrees/worktree_foo/x' },
            { text: 'URL https://github.com/acme/workspace/blob/sessions/ses_1.ts' },
            {
              text: 'URL https://github.com/acme/workspace/blob/sessions/ses_420ae020-e3c4-4e67-878b-66672c3d997e',
            },
            {
              text: 'URL https://github.com/workspace/acme/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e/a.ts',
            },
            {
              text: 'Encoded https://github.com/acme%2Fworkspace%2Foauth-google-1234%2Fsessions%2Fagent_420ae020-e3c4-4e67-878b-66672c3d997e/a.ts',
            },
          ],
        },
      ],
    };
    expect(projectPublicSharedSnapshot(isolated)).toEqual(isolated);

    const bareUuidSessionDir =
      '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/oauth-google-1234/sessions/420ae020-e3c4-4e67-878b-66672c3d997e';
    const bareUuidSnapshot = {
      info: { id: 'ses_uuid' },
      messages: [
        {
          info: { role: 'user' },
          parts: [{ text: `Read file://${bareUuidSessionDir}/src/a.ts` }],
        },
      ],
    };
    expect(projectPublicSharedSnapshot(bareUuidSnapshot).messages[0]?.parts).toEqual([
      { text: `Read file://${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/src/a.ts` },
    ]);

    const uuidSessionDir =
      '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/oauth-google-1234/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e';
    const embeddedForms = {
      info: { id: 'ses_forms' },
      messages: [
        {
          info: { role: 'user' },
          parts: [
            { text: `diff --git a${uuidSessionDir}/a.ts b${uuidSessionDir}/a.ts` },
            { text: `-I${uuidSessionDir}/include` },
            { text: `**${uuidSessionDir}/a.ts**` },
            { text: `|${uuidSessionDir}/a.ts|` },
            { text: `\u001b[32m${uuidSessionDir}/a.ts\u001b[0m` },
            { text: `vscode://file${uuidSessionDir}/a.ts` },
            { text: `file://localhost${uuidSessionDir}/a.ts` },
            { text: `file://sandbox-1${uuidSessionDir}/a.ts` },
            { text: `+${uuidSessionDir}/a.ts -${uuidSessionDir}/b.ts @${uuidSessionDir}/c.ts` },
            { text: `-isystem${uuidSessionDir}/inc $ROOT${uuidSessionDir}/d.ts` },
            {
              text: `http://localhost:3000/@fs${uuidSessionDir}/a.ts http://localhost:3000${uuidSessionDir}/f.ts 日本語${uuidSessionDir}/e.ts`,
            },
            {
              text: `\${ROOT}${uuidSessionDir}/a.ts )${uuidSessionDir}/b.ts !${uuidSessionDir}/c.ts cursor://file${uuidSessionDir}/d.ts`,
            },
            {
              text: `/tmp/a\u0000${uuidSessionDir}/a.ts /tmp/a.log: \${ROOT}${uuidSessionDir}/b.ts`,
            },
            { text: `file://${uuidSessionDir.replace('/workspace/', '/workspace//')}/a.ts` },
            { text: encodeURIComponent(`file://${uuidSessionDir}/a.ts`) },
            { text: `https://host/${encodeURIComponent(`${uuidSessionDir}/a.ts`)}` },
          ],
        },
      ],
    };
    const projectedForms = projectPublicSharedSnapshot(embeddedForms);
    const serializedForms = JSON.stringify(projectedForms);
    expect(serializedForms).not.toContain('33c8c114-791f-463c-9f7f-fe74b284cfcf');
    expect(serializedForms).not.toContain('oauth-google-1234');
    expect(serializedForms).not.toContain('agent_420ae020-e3c4-4e67-878b-66672c3d997e');

    // Non-UUID prefixed Cloud Agent paths in embedded forms + trailing period + `$` replacement safety.
    const shortSessionDir = '/workspace/oauth-google-1234/sessions/ses_1234567890abcdef';
    const shortForms = {
      info: { id: 'ses_short_forms' },
      messages: [
        {
          info: { role: 'user' },
          parts: [
            { text: `diff --git a${shortSessionDir}/a.ts b${shortSessionDir}/a.ts` },
            { text: `-I${shortSessionDir}/include` },
            { text: `vscode://file${shortSessionDir}/a.ts` },
            { text: `vscode://file${shortSessionDir.replace('/workspace/', '/workspace//')}/a.ts` },
            { text: `file://localhost${shortSessionDir}/a.ts` },
            {
              text: `file://localhost${shortSessionDir.replace('/workspace/', '/workspace/./')}/a.ts`,
            },
            {
              text: `file://localhost${shortSessionDir.replace('/workspace/', '/work%73pace/')}/a.ts`,
            },
            {
              text: `vscode://file${shortSessionDir.replace('/workspace/', '/workspace%2F')}/a.ts`,
            },
            { text: `file://sandbox-1${shortSessionDir}/a.ts` },
            {
              text: `+${shortSessionDir}/a.ts -${shortSessionDir}/b.ts -isystem${shortSessionDir}/inc`,
            },
            { text: `http://localhost:3000/@fs${shortSessionDir}/a.ts` },
            { text: `/${shortSessionDir}/a.ts` },
            { text: `Read ${shortSessionDir}.` },
            { text: `?path=${encodeURIComponent(`${shortSessionDir}/a.ts`)},next=1` },
          ],
        },
      ],
    };
    const projectedShort = projectPublicSharedSnapshot(shortForms);
    expect(JSON.stringify(projectedShort)).not.toContain('oauth-google-1234');
    expect(projectedShort.messages[0]?.parts[12]).toEqual({
      text: `Read ${PUBLIC_SHARED_WORKSPACE_DIRECTORY}.`,
    });
    expect(projectedShort.messages[0]?.parts[13]).toEqual({
      text: `?path=${encodeURIComponent(`${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/a.ts`)},next=1`,
    });
    const dollarProjector = createPublicShareTextProjector([], '/public/$&/$1/$$');
    expect(dollarProjector(`Read ${shortSessionDir}/a.ts`)).toBe('Read /public/$&/$1/$$/a.ts');

    const sessionDir =
      '/workspace/33c8c114-791f-463c-9f7f-fe74b284cfcf/oauth-google-1234/sessions/agent_420ae020-e3c4-4e67-878b-66672c3d997e';
    const userOnly = {
      info: { id: 'ses_1' },
      messages: [{ info: { role: 'user' }, parts: [{ text: `Check ${sessionDir}/README.md` }] }],
    };
    const projected = projectPublicSharedSnapshot(userOnly, [{ directory: sessionDir }]);
    expect(projected.messages[0]?.parts).toEqual([
      { text: `Check ${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/README.md` },
    ]);
  });

  it('leaves non-candidate strings untouched while projecting candidate strings for any directory count', () => {
    const manyDirectories = Array.from(
      { length: 64 },
      (_, index) => `/workspace/agent-${index}/worktrees/worktree_${generatedUuid(index)}`
    );
    const plain = {
      text: 'plain text',
      nested: { output: 'plain output' },
      list: ['plain list'],
    };
    expect(
      projectPrivateWorktreePaths(
        plain,
        manyDirectories.map(directory => ({ directory })),
        publicDirectory
      )
    ).toEqual(plain);

    const candidates = {
      texts: [
        `Read ${manyDirectories[0]}/file.txt`,
        `Read ${manyDirectories[1]}/file.txt`,
        `Read ${manyDirectories[0].toUpperCase()}/file.txt`,
      ],
    };
    expect(
      projectPrivateWorktreePaths(
        candidates,
        manyDirectories.map(directory => ({ directory })),
        publicDirectory
      )
    ).toEqual({
      texts: [
        `Read ${publicDirectory}/file.txt`,
        `Read ${publicDirectory}/file.txt`,
        `Read ${publicDirectory}/file.txt`,
      ],
    });
  });

  it('prefers the leftmost longest directory when directories overlap as suffixes', () => {
    const outer = `/workspace/nested/worktrees/worktree_${generatedUuid(0)}`;
    const suffix = `/nested/worktrees/worktree_${generatedUuid(0)}`;
    const mixedCaseOuter = outer
      .split('')
      .map((char, index) => (index % 2 === 0 ? char.toUpperCase() : char.toLowerCase()))
      .join('');

    const projected = projectPrivateWorktreePaths(
      {
        whole: `${outer}/file.txt`,
        mixedCase: `${mixedCaseOuter}/file.txt`,
        suffixOnly: `${suffix}/file.txt`,
      },
      [{ directory: outer }, { directory: suffix }],
      publicDirectory
    );

    expect(projected).toEqual({
      whole: `${publicDirectory}/file.txt`,
      mixedCase: `${publicDirectory}/file.txt`,
      suffixOnly: `${publicDirectory}/file.txt`,
    });
  });

  it('projects adversarial shared-prefix directory metadata without building a dynamic alternation RegExp', () => {
    const prefix = `/workspace/${'a'.repeat(64)}`;
    const directories = Array.from(
      { length: 320 },
      (_, index) =>
        `${prefix}${index.toString().padStart(4, '0')}/worktrees/worktree_${generatedUuid(index)}`
    );
    const text = [
      ...directories.map(directory => `${directory}/file.txt`),
      `${prefix}9999/worktrees/worktree_${generatedUuid(9999)}`,
    ].join('\n');

    const patterns: string[] = [];
    const NativeRegExp = globalThis.RegExp;
    const RecordingRegExp = new Proxy(NativeRegExp, {
      construct(target, args) {
        const pattern: unknown = args[0];
        if (typeof pattern === 'string') patterns.push(pattern);
        return Reflect.construct(target, args) as RegExp;
      },
    });

    vi.stubGlobal('RegExp', RecordingRegExp);
    let projectedText: string | undefined;
    try {
      projectedText = projectPrivateWorktreePaths(
        { text },
        directories.map(directory => ({ directory })),
        publicDirectory
      ).text;
    } finally {
      vi.unstubAllGlobals();
    }

    expect(patterns.filter(pattern => pattern.includes('|'))).toEqual([]);
    expect(projectedText).toBe(
      [
        ...directories.map(() => `${publicDirectory}/file.txt`),
        `${prefix}9999/worktrees/worktree_${generatedUuid(9999)}`,
      ].join('\n')
    );
  });

  it('projects wide-branching adversarial metadata with a long non-matching prefix in linear time', () => {
    const sharedSuffix = `/worktrees/worktree_${generatedUuid(0)}`;
    const directories = Array.from(
      { length: 8192 },
      (_, index) => `/${String.fromCharCode(0x4e00 + index)}${sharedSuffix}`
    );
    const longNonMatch = `${'/'.repeat(1_000_000)}${sharedSuffix}`;
    const repeatedNonMatch = `/${sharedSuffix}`.repeat(20_000);
    const matched = `Read ${directories[0]}/file.txt`;

    const projected = projectPrivateWorktreePaths(
      { longNonMatch, repeatedNonMatch, matched },
      directories.map(directory => ({ directory })),
      publicDirectory
    );

    expect(projected.longNonMatch).toBe(longNonMatch);
    expect(projected.repeatedNonMatch).toBe(repeatedNonMatch);
    expect(projected.matched).toBe(`Read ${publicDirectory}/file.txt`);
  });

  it('does not fold non-ASCII code units into ASCII during case-insensitive matching', () => {
    const asciiDirectory = `/workspace/i/worktrees/worktree_${generatedUuid(0)}`;
    const dotlessDirectory = `/workspace/\u0131/worktrees/worktree_${generatedUuid(0)}`;
    const dotlessText = `Read ${dotlessDirectory}/file.txt`;
    const dotlessUpperText = `Read ${dotlessDirectory.toUpperCase()}/file.txt`;

    expect(
      projectPrivateWorktreePaths(
        { text: dotlessText },
        [{ directory: asciiDirectory }],
        publicDirectory
      ).text
    ).toBe(dotlessText);
    expect(
      projectPrivateWorktreePaths(
        { text: dotlessUpperText },
        [{ directory: dotlessDirectory }],
        publicDirectory
      ).text
    ).toBe(dotlessUpperText);
  });

  it('substitutes publicDirectory literally when it contains $ replacement metacharacters', () => {
    const literalPublicDirectory = '/public/$&/$1/$$/prefix-$`';
    const projected = projectPrivateWorktreePaths(
      { text: `Read ${privateDirectory}/file.txt` },
      [{ directory: privateDirectory }],
      literalPublicDirectory
    );

    expect(projected).toEqual({
      text: `Read ${literalPublicDirectory}/file.txt`,
    });
  });

  it('returns the input unchanged when no directory is collected', () => {
    const sample = {
      text: `Read ${privateDirectory}/file.txt`,
      nested: [{ output: 'plain' }],
    };
    const original = structuredClone(sample);

    const empty = projectPrivateWorktreePaths(sample, [], publicDirectory);
    const invalid = projectPrivateWorktreePaths(
      sample,
      [{ directory: '/legacy/checkout' }, { role: 'user', path: { cwd: privateDirectory } }],
      publicDirectory
    );

    expect(empty).toEqual(sample);
    expect(empty).not.toBe(sample);
    expect(empty.nested).not.toBe(sample.nested);
    expect(invalid).toEqual(sample);
    expect(sample).toEqual(original);
  });
});

describe('projectPublicStoredMessage', () => {
  it('retains already-public typed file and patch path suffixes', () => {
    const file = `/cloud-agent/sessions/${kiloSessionId}/native-permission.txt`;
    expect(
      projectPublicPart(
        {
          id: 'prt_patch',
          sessionID: kiloSessionId,
          messageID: 'msg_patch',
          type: 'patch',
          hash: 'hash',
          files: [file],
        },
        kiloSessionId
      )
    ).toMatchObject({ files: [file] });
    expect(
      projectPublicPart(
        {
          id: 'prt_file',
          sessionID: kiloSessionId,
          messageID: 'msg_file',
          type: 'file',
          mime: 'text/plain',
          url: 'data:text/plain,safe',
          source: { type: 'file', path: file, text: { value: 'file', start: 0, end: 4 } },
        },
        kiloSessionId
      )
    ).toMatchObject({ source: { path: file } });
  });
  it.each(['/workspace/app', `/cloud-agent/sessions/${kiloSessionId}`])(
    'projects captured stored write metadata when assistant cwd is %s',
    cwd => {
      const publicDirectory = `/cloud-agent/sessions/${kiloSessionId}`;
      const content =
        'permission-e2e\n\n<system-reminder>\nKeep /workspace/app/native-permission.txt as user content\n</system-reminder>';
      const patch = `Index: /workspace/app/native-permission.txt\n===================================================================\n--- /workspace/app/native-permission.txt\n+++ /workspace/app/native-permission.txt\n@@ -0,0 +1,5 @@\n+${content.replaceAll('\n', '\n+')}\n\\ No newline at end of file\n`;
      const message = {
        info: {
          id: 'msg_captured_write',
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 100, completed: 101 },
          parentID: 'msg_user',
          modelID: 'fake-deterministic',
          providerID: 'kilo',
          mode: 'native-probe',
          agent: 'native-probe',
          path: { cwd, root: cwd },
          cost: 0,
          tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          finish: 'tool-calls',
        },
        parts: [
          {
            id: 'prt_captured_write',
            sessionID: kiloSessionId,
            messageID: 'msg_captured_write',
            type: 'tool',
            callID: 'call_write',
            tool: 'write',
            state: {
              status: 'completed',
              input: { filePath: 'native-permission.txt', content },
              output: 'Wrote file successfully.',
              title: 'native-permission.txt',
              metadata: {
                diagnostics: {},
                filepath: '/workspace/app/native-permission.txt',
                exists: false,
                diff: patch,
                filediff: {
                  file: '/workspace/app/native-permission.txt',
                  patch,
                  additions: 5,
                  deletions: 0,
                },
                truncated: false,
                approval: { source: 'manual' },
              },
              time: { start: 100, end: 101 },
            },
          },
        ],
      } satisfies KiloSdkStoredMessage;
      const original = structuredClone(message);
      const publicFile = `${publicDirectory}/native-permission.txt`;
      const publicPatch = patch
        .replaceAll('Index: /workspace/app/native-permission.txt', `Index: ${publicFile}`)
        .replaceAll('--- /workspace/app/native-permission.txt', `--- ${publicFile}`)
        .replaceAll('+++ /workspace/app/native-permission.txt', `+++ ${publicFile}`);
      expect(projectPublicStoredMessage(message, kiloSessionId)).toEqual({
        info: { ...message.info, path: { cwd: publicDirectory, root: publicDirectory } },
        parts: [
          {
            ...message.parts[0],
            state: {
              ...message.parts[0].state,
              metadata: {
                ...message.parts[0].state.metadata,
                filepath: publicFile,
                diff: publicPatch,
                filediff: {
                  ...message.parts[0].state.metadata.filediff,
                  file: publicFile,
                  patch: publicPatch,
                },
              },
            },
          },
        ],
      });
      expect(projectPublicPart(message.parts[0], kiloSessionId)).toMatchObject({
        state: {
          input: { content },
          metadata: {
            filepath: publicFile,
            diff: publicPatch,
            filediff: { file: publicFile },
          },
        },
      });
      const infoWithMetadata = {
        ...message.info,
        filepath: '/workspace/app/native-permission.txt',
      };
      expect(projectPublicMessageInfo(infoWithMetadata, kiloSessionId)).toMatchObject({
        filepath: publicFile,
      });
      expect(message).toEqual(original);
    }
  );
  it('redacts wrapper-local file URLs from typed stored file parts while preserving data URLs', () => {
    const projected = projectPublicStoredMessage(
      {
        info: {
          id: 'msg_files',
          sessionID: kiloSessionId,
          role: 'user',
          time: { created: 100 },
          agent: 'build',
          model: { providerID: 'test', modelID: 'fake' },
        },
        parts: [
          {
            id: 'prt_local_file',
            sessionID: kiloSessionId,
            messageID: 'msg_files',
            type: 'file',
            mime: 'text/plain',
            url: 'file:///workspace/private/secret.txt',
          },
          {
            id: 'prt_data_file',
            sessionID: kiloSessionId,
            messageID: 'msg_files',
            type: 'file',
            mime: 'text/plain',
            url: 'data:text/plain,safe',
          },
          {
            id: 'prt_tool',
            sessionID: kiloSessionId,
            messageID: 'msg_files',
            type: 'tool',
            callID: 'call_files',
            tool: 'read',
            state: {
              status: 'completed',
              input: {},
              output: 'safe',
              title: 'read',
              metadata: {},
              time: { start: 100, end: 101 },
              attachments: [
                {
                  id: 'prt_local_attachment',
                  sessionID: kiloSessionId,
                  messageID: 'msg_files',
                  type: 'file',
                  mime: 'text/plain',
                  url: 'file:///workspace/private/attachment.txt',
                },
              ],
            },
          },
        ],
      },
      kiloSessionId
    );

    expect(projected.parts).toMatchObject([
      { url: '' },
      { url: 'data:text/plain,safe' },
      { state: { attachments: [{ url: '' }] } },
    ]);
  });

  it('rewrites grouped structured checkout paths while preserving text and tool outputs', () => {
    const privateDirectory =
      '/workspace/private/worktrees/worktree_12345678-1234-4234-8234-123456789abc';
    const publicDirectory = `/cloud-agent/sessions/${kiloSessionId}`;
    const projected = projectPublicStoredMessage(
      {
        info: {
          id: 'msg_grouped',
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 100, completed: 101 },
          parentID: 'msg_user',
          modelID: 'fake',
          providerID: 'kilo',
          mode: 'code',
          agent: 'code',
          path: { cwd: privateDirectory, root: privateDirectory },
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: 'prt_grouped_tool',
            sessionID: kiloSessionId,
            messageID: 'msg_grouped',
            type: 'tool',
            callID: 'call_grouped',
            tool: 'edit',
            state: {
              status: 'completed',
              input: { filePath: `${privateDirectory}/shared.txt`, unrelated: '/owner/project' },
              output: `Read ${privateDirectory}/shared.txt without losing file contents`,
              title: 'edit',
              metadata: {
                filepath: `${privateDirectory}/shared.txt`,
                display: { path: `${privateDirectory}/shared.txt` },
                filediff: {
                  file: `${privateDirectory}/shared.txt`,
                  patch: `--- ${privateDirectory}/shared.txt\n+file contents`,
                },
                outputs: [
                  `${privateDirectory}/nested.txt`,
                  { output: `Created ${privateDirectory}/other.txt`, relative: 'src/relative.ts' },
                ],
              },
              time: { start: 100, end: 101 },
            },
          },
          {
            id: 'prt_grouped_text',
            sessionID: kiloSessionId,
            messageID: 'msg_grouped',
            type: 'text',
            text: `Updated ${privateDirectory}/shared.txt and src/relative.ts`,
          },
        ],
      },
      kiloSessionId
    );

    expect(projected.info).toMatchObject({ path: { cwd: publicDirectory, root: publicDirectory } });
    expect(projected.parts).toMatchObject([
      {
        state: {
          input: { filePath: `${publicDirectory}/shared.txt`, unrelated: '/owner/project' },
          output: `Read ${privateDirectory}/shared.txt without losing file contents`,
          metadata: {
            filepath: `${publicDirectory}/shared.txt`,
            display: { path: `${publicDirectory}/shared.txt` },
            filediff: {
              file: `${publicDirectory}/shared.txt`,
              patch: `--- ${publicDirectory}/shared.txt\n+file contents`,
            },
            outputs: [
              `${privateDirectory}/nested.txt`,
              { output: `Created ${privateDirectory}/other.txt`, relative: 'src/relative.ts' },
            ],
          },
        },
      },
      { text: `Updated ${privateDirectory}/shared.txt and src/relative.ts` },
    ]);
  });

  it('does not discover private prefixes from free text in legacy or user messages', () => {
    const mentionedDirectory =
      '/workspace/private/worktrees/worktree_12345678-1234-4234-8234-123456789abc';
    const text = `Keep ${mentionedDirectory}/example.txt and src/relative.ts as written`;
    const projected = projectPublicStoredMessage(
      {
        info: {
          id: 'msg_legacy',
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 100 },
          parentID: 'msg_user',
          modelID: 'fake',
          providerID: 'kilo',
          mode: 'code',
          agent: 'code',
          path: { cwd: '/legacy/checkout', root: '/legacy/checkout' },
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: 'prt_legacy_text',
            sessionID: kiloSessionId,
            messageID: 'msg_legacy',
            type: 'text',
            text,
          },
        ],
      },
      kiloSessionId
    );

    expect(projected.parts).toMatchObject([{ text }]);
    const userMessage = projectPublicStoredMessage(
      {
        info: {
          id: 'msg_user',
          sessionID: kiloSessionId,
          role: 'user',
          time: { created: 100 },
          agent: 'code',
          model: { providerID: 'kilo', modelID: 'fake' },
        },
        parts: [{ ...projected.parts[0], messageID: 'msg_user' }],
      },
      kiloSessionId
    );
    expect(userMessage.parts).toMatchObject([{ text }]);
  });

  it.each([
    ['file:///workspace/private/resource.txt', ''],
    ['FILE://localhost/workspace/private/resource.txt', ''],
    ['https://example.com/resource.txt', 'https://example.com/resource.txt'],
    ['data:text/plain,safe', 'data:text/plain,safe'],
  ])('projects typed resource URI %s without changing SDK resource fields', (uri, publicUri) => {
    const projected = projectPublicStoredMessage(
      {
        info: {
          id: 'msg_resource',
          sessionID: kiloSessionId,
          role: 'user',
          time: { created: 100 },
          agent: 'build',
          model: { providerID: 'test', modelID: 'fake' },
        },
        parts: [
          {
            id: 'prt_resource',
            sessionID: kiloSessionId,
            messageID: 'msg_resource',
            type: 'file',
            mime: 'text/plain',
            url: 'data:text/plain,safe',
            source: {
              type: 'resource',
              text: { value: 'private', start: 0, end: 7 },
              clientName: 'wrapper',
              uri,
            },
          },
        ],
      },
      kiloSessionId
    );

    expect(projected.parts).toMatchObject([
      {
        url: 'data:text/plain,safe',
        source: {
          type: 'resource',
          text: { value: 'private', start: 0, end: 7 },
          clientName: 'wrapper',
          uri: publicUri,
        },
      },
    ]);
  });
});

describe('private workspace projector cache and owned snapshot projection', () => {
  const privateWorktree = `/workspace/private/worktrees/worktree_${generatedUuid(100)}`;
  const publicDirectory = `/cloud-agent/sessions/${kiloSessionId}`;
  const privateSession = '/workspace/acme/user/sessions/ses_projection_test';

  beforeEach(() => {
    invalidatePrivateWorkspaceTextProjectorCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    invalidatePrivateWorkspaceTextProjectorCache();
  });

  it('reuses a primed matcher and builds it once across repeated projections', () => {
    const before = getPrivateWorkspaceProjectorCacheStats();
    const first = createPrivateWorkspaceTextProjector([privateWorktree], publicDirectory);
    const afterFirst = getPrivateWorkspaceProjectorCacheStats();
    expect(afterFirst.builds - before.builds).toBe(1);
    expect(afterFirst.entries).toBe(1);

    const second = createPrivateWorkspaceTextProjector([privateWorktree], publicDirectory);
    expect(second).toBe(first);
    expect(getPrivateWorkspaceProjectorCacheStats().builds - before.builds).toBe(1);

    const beforeLoop = getPrivateWorkspaceProjectorCacheStats().builds;
    for (let index = 0; index < 25; index += 1) {
      const projected = projectPrivateWorktreePaths(
        { text: `Read ${privateWorktree}/file-${index}.ts` },
        [{ directory: privateWorktree }],
        publicDirectory
      );
      expect(projected.text).toBe(`Read ${publicDirectory}/file-${index}.ts`);
    }
    expect(getPrivateWorkspaceProjectorCacheStats().builds - beforeLoop).toBe(0);
  });

  it('keys cached matchers by directory order and public directory', () => {
    const otherWorktree = `/workspace/other/worktrees/worktree_${generatedUuid(101)}`;
    const before = getPrivateWorkspaceProjectorCacheStats().builds;

    const forward = createPrivateWorkspaceTextProjector(
      [privateWorktree, otherWorktree],
      publicDirectory
    );
    const reversed = createPrivateWorkspaceTextProjector(
      [otherWorktree, privateWorktree],
      publicDirectory
    );
    const otherDestination = createPrivateWorkspaceTextProjector(
      [privateWorktree, otherWorktree],
      '/cloud-agent/other'
    );

    expect(reversed).not.toBe(forward);
    expect(otherDestination).not.toBe(forward);
    expect(getPrivateWorkspaceProjectorCacheStats().builds - before).toBe(3);
  });

  it('retains the original directory values when the caller later mutates its array', () => {
    const directories = [privateWorktree];
    const projector = createPrivateWorkspaceTextProjector(directories, publicDirectory);
    directories[0] = '/workspace/changed/worktrees/worktree_' + generatedUuid(102);
    directories.push('/workspace/extra/worktrees/worktree_' + generatedUuid(103));

    expect(projector(`Read ${privateWorktree}/a.ts`)).toBe(`Read ${publicDirectory}/a.ts`);
    const rebuilt = createPrivateWorkspaceTextProjector(directories, publicDirectory);
    expect(rebuilt).not.toBe(projector);
  });

  it('builds the percent-encoded matcher only on its first actual use', () => {
    const before = getPrivateWorkspaceProjectorCacheStats().encodedBuilds;
    const projector = createPrivateWorkspaceTextProjector([privateWorktree], publicDirectory);
    expect(getPrivateWorkspaceProjectorCacheStats().encodedBuilds - before).toBe(0);

    expect(projector(`Read ${privateWorktree}/a.ts`)).toBe(`Read ${publicDirectory}/a.ts`);
    expect(getPrivateWorkspaceProjectorCacheStats().encodedBuilds - before).toBe(0);

    const encoded = encodeURIComponent(`${privateWorktree}/a b.ts`);
    expect(projector(`?path=${encoded}`)).toBe(
      `?path=${encodeURIComponent(`${publicDirectory}/a b.ts`)}`
    );
    expect(getPrivateWorkspaceProjectorCacheStats().encodedBuilds - before).toBe(1);

    expect(projector(`?path=${encoded}`)).toBe(
      `?path=${encodeURIComponent(`${publicDirectory}/a b.ts`)}`
    );
    expect(getPrivateWorkspaceProjectorCacheStats().encodedBuilds - before).toBe(1);
  });

  it('expires cached matchers after the configured TTL', () => {
    vi.useFakeTimers();
    const start = Date.now();
    vi.setSystemTime(start);
    const before = getPrivateWorkspaceProjectorCacheStats().builds;
    const first = createPrivateWorkspaceTextProjector([privateWorktree], publicDirectory);
    expect(getPrivateWorkspaceProjectorCacheStats().builds - before).toBe(1);

    vi.setSystemTime(start + PRIVATE_WORKSPACE_PROJECTOR_CACHE_TTL_MS - 1);
    expect(createPrivateWorkspaceTextProjector([privateWorktree], publicDirectory)).toBe(first);
    expect(getPrivateWorkspaceProjectorCacheStats().builds - before).toBe(1);

    vi.setSystemTime(start + PRIVATE_WORKSPACE_PROJECTOR_CACHE_TTL_MS);
    const expired = createPrivateWorkspaceTextProjector([privateWorktree], publicDirectory);
    expect(expired).not.toBe(first);
    expect(getPrivateWorkspaceProjectorCacheStats().builds - before).toBe(2);
  });

  it('evicts the oldest cached matchers when the entry limit is reached', () => {
    const directoryAt = (index: number) =>
      `/workspace/agent-${index}/worktrees/worktree_${generatedUuid(200 + index)}`;
    const firstDirectories = [directoryAt(0)];
    const first = createPrivateWorkspaceTextProjector(firstDirectories, publicDirectory);
    for (let index = 1; index < PRIVATE_WORKSPACE_PROJECTOR_CACHE_MAX_ENTRIES; index += 1) {
      createPrivateWorkspaceTextProjector([directoryAt(index)], publicDirectory);
    }
    expect(getPrivateWorkspaceProjectorCacheStats().entries).toBe(
      PRIVATE_WORKSPACE_PROJECTOR_CACHE_MAX_ENTRIES
    );

    createPrivateWorkspaceTextProjector(
      [directoryAt(PRIVATE_WORKSPACE_PROJECTOR_CACHE_MAX_ENTRIES)],
      publicDirectory
    );
    expect(getPrivateWorkspaceProjectorCacheStats().entries).toBe(
      PRIVATE_WORKSPACE_PROJECTOR_CACHE_MAX_ENTRIES
    );
    const beforeRebuild = getPrivateWorkspaceProjectorCacheStats().builds;
    const evicted = createPrivateWorkspaceTextProjector(firstDirectories, publicDirectory);
    expect(evicted).not.toBe(first);
    expect(getPrivateWorkspaceProjectorCacheStats().builds - beforeRebuild).toBe(1);
  });

  it('bounds retained input size and bypasses oversized entries', () => {
    const largeDirectory = `/${'a'.repeat(Math.floor(PRIVATE_WORKSPACE_PROJECTOR_CACHE_MAX_INPUT_CHARS / 2))}`;
    const otherLargeDirectory = `/${'b'.repeat(Math.floor(PRIVATE_WORKSPACE_PROJECTOR_CACHE_MAX_INPUT_CHARS / 2))}`;
    const first = createPrivateWorkspaceTextProjector([largeDirectory], publicDirectory);
    const second = createPrivateWorkspaceTextProjector([otherLargeDirectory], publicDirectory);
    expect(second).not.toBe(first);
    expect(getPrivateWorkspaceProjectorCacheStats().retainedInputChars).toBeLessThanOrEqual(
      PRIVATE_WORKSPACE_PROJECTOR_CACHE_MAX_INPUT_CHARS
    );
    const beforeEvicted = getPrivateWorkspaceProjectorCacheStats().builds;
    expect(createPrivateWorkspaceTextProjector([largeDirectory], publicDirectory)).not.toBe(first);
    expect(getPrivateWorkspaceProjectorCacheStats().builds - beforeEvicted).toBe(1);

    invalidatePrivateWorkspaceTextProjectorCache();
    const oversized = `/${'c'.repeat(PRIVATE_WORKSPACE_PROJECTOR_CACHE_MAX_INPUT_CHARS)}`;
    const beforeOversized = getPrivateWorkspaceProjectorCacheStats().builds;
    const oversizedFirst = createPrivateWorkspaceTextProjector([oversized], publicDirectory);
    const oversizedSecond = createPrivateWorkspaceTextProjector([oversized], publicDirectory);
    expect(oversizedSecond).not.toBe(oversizedFirst);
    expect(getPrivateWorkspaceProjectorCacheStats().entries).toBe(0);
    expect(getPrivateWorkspaceProjectorCacheStats().builds - beforeOversized).toBe(2);
  });

  it('drops cached matchers on explicit invalidation', () => {
    const before = getPrivateWorkspaceProjectorCacheStats().builds;
    const first = createPrivateWorkspaceTextProjector([privateWorktree], publicDirectory);
    invalidatePrivateWorkspaceTextProjectorCache();
    expect(getPrivateWorkspaceProjectorCacheStats().entries).toBe(0);
    const second = createPrivateWorkspaceTextProjector([privateWorktree], publicDirectory);
    expect(second).not.toBe(first);
    expect(getPrivateWorkspaceProjectorCacheStats().builds - before).toBe(2);
  });

  it('reuses unchanged branches for owned JSON snapshots without cloning', () => {
    const snapshot = {
      info: { id: 'ses_owned' },
      messages: [{ info: { role: 'user' }, parts: [{ text: 'plain text' }] }],
      extra: { nested: [1, true, null, { label: 'plain' }] },
    };
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    try {
      const projected = projectPublicSharedSnapshot(snapshot, [], { ownedSnapshot: true });
      expect(cloneSpy).not.toHaveBeenCalled();
      expect(projected).toBe(snapshot);
      expect(projected.extra).toBe(snapshot.extra);
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it('reuses unchanged branches while projecting changed owned snapshot branches', () => {
    const input = {
      info: { directory: privateSession },
      messages: [
        {
          info: { role: 'assistant', path: { cwd: privateSession, root: privateSession } },
          parts: [{ text: `Read ${privateSession}/src/a.ts` }],
        },
        { info: { role: 'user' }, parts: [{ text: 'plain text' }] },
      ],
      extra: { unchanged: ['a', 'b'], count: 2 },
    };
    const original = structuredClone(input);
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    try {
      const projected = projectPublicSharedSnapshot(input, [], { ownedSnapshot: true });
      expect(cloneSpy).not.toHaveBeenCalled();
      expect(projected).not.toBe(input);
      expect(projected.info).not.toBe(input.info);
      expect(projected.info.directory).toBe(PUBLIC_SHARED_WORKSPACE_DIRECTORY);
      expect(projected.messages[0]?.parts).toEqual([
        { text: `Read ${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/src/a.ts` },
      ]);
      expect(projected.messages[1]).toBe(input.messages[1]);
      expect(projected.extra).toBe(input.extra);
      expect(input).toEqual(original);
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it('preserves key order and collision suffixes in owned snapshot objects', () => {
    const input = {
      info: { id: 'ses_keys' },
      messages: [],
      files: {
        [`${privateSession}/a.ts`]: 1,
        [`${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/a.ts`]: 2,
        [`${privateSession.toUpperCase()}/a.ts`]: 3,
        other: 4,
      },
    };
    const projected = projectPublicSharedSnapshot(input, [{ directory: privateSession }], {
      ownedSnapshot: true,
    });
    expect(Object.entries(projected.files)).toEqual([
      [`${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/a.ts#2`, 1],
      [`${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/a.ts`, 2],
      [`${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/a.ts#3`, 3],
      ['other', 4],
    ]);
    expect(Object.keys(input.files)).toEqual([
      `${privateSession}/a.ts`,
      `${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/a.ts`,
      `${privateSession.toUpperCase()}/a.ts`,
      'other',
    ]);
  });

  it('keeps detached clone isolation as the default for shared snapshots', () => {
    const snapshot = {
      info: { id: 'ses_default' },
      messages: [{ info: { role: 'user' }, parts: [{ text: 'plain text' }] }],
      extra: { label: 'plain' },
    };
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    try {
      const projected = projectPublicSharedSnapshot(snapshot);
      expect(cloneSpy).toHaveBeenCalledTimes(1);
      expect(projected).not.toBe(snapshot);
      expect(projected.messages).not.toBe(snapshot.messages);
      expect(projected.extra).not.toBe(snapshot.extra);
      projected.extra.label = 'changed';
      expect(snapshot.extra.label).toBe('plain');
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it('falls back to clone semantics for owned snapshots outside the JSON tree shape', () => {
    const when = new Date('2026-01-02T03:04:05.000Z');
    const snapshot = { info: { id: 'ses_date' }, messages: [], when };
    const projected = projectPublicSharedSnapshot(snapshot, [], { ownedSnapshot: true });
    expect(projected).not.toBe(snapshot);
    expect(projected.when).toBeInstanceOf(Date);
    expect(projected.when).not.toBe(when);
    expect(projected.when.getTime()).toBe(when.getTime());
    expect(snapshot.when).toBe(when);
  });

  it('falls back to clone semantics for hidden or accessor owned snapshot properties', () => {
    const hidden = { info: { id: 'ses_hidden' }, messages: [], extra: { label: 'plain' } };
    Object.defineProperty(hidden.extra, 'secret', {
      value: `${privateSession}/hidden.ts`,
      enumerable: false,
    });
    const hiddenProjected = projectPublicSharedSnapshot(hidden, [], { ownedSnapshot: true });
    expect(hiddenProjected).not.toBe(hidden);
    expect(hiddenProjected.extra).not.toBe(hidden.extra);
    expect(Object.prototype.hasOwnProperty.call(hiddenProjected.extra, 'secret')).toBe(false);

    const accessorInput = {
      info: {
        id: 'ses_accessor',
        directory: privateSession,
        get computed() {
          return `${privateSession}/computed.ts`;
        },
      },
      messages: [],
    };
    const accessorProjected = projectPublicSharedSnapshot(accessorInput, [], {
      ownedSnapshot: true,
    });
    expect(accessorProjected).not.toBe(accessorInput);
    expect(accessorProjected.info.directory).toBe(PUBLIC_SHARED_WORKSPACE_DIRECTORY);
    expect(accessorProjected.info.computed).toBe(
      `${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/computed.ts`
    );
    expect(Object.getOwnPropertyDescriptor(accessorProjected.info, 'computed')).toMatchObject({
      value: `${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/computed.ts`,
      enumerable: true,
    });
  });

  it('falls back to clone semantics for non-extensible, null-prototype and array-subclass owned snapshots', () => {
    const frozenExtra = Object.freeze({ label: 'plain' });
    const frozen = { info: { id: 'ses_frozen' }, messages: [], extra: frozenExtra };
    const frozenProjected = projectPublicSharedSnapshot(frozen, [], { ownedSnapshot: true });
    expect(frozenProjected).not.toBe(frozen);
    expect(frozenProjected.extra).not.toBe(frozenExtra);
    expect(frozenProjected.extra).toEqual({ label: 'plain' });
    expect(Object.isFrozen(frozen.extra)).toBe(true);

    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      info: { id: 'ses_null_proto' },
      messages: [],
    });
    const nullProtoProjected = projectPublicSharedSnapshot(
      nullProto as { info: { id: string }; messages: [] },
      [],
      { ownedSnapshot: true }
    );
    expect(nullProtoProjected).not.toBe(nullProto);
    expect(Object.getPrototypeOf(nullProtoProjected)).toBe(Object.prototype);

    class CustomArray extends Array<unknown> {}
    const customArray = new CustomArray(1, 2);
    const subclassed = { info: { id: 'ses_array' }, messages: [], extra: customArray };
    const subclassedProjected = projectPublicSharedSnapshot(subclassed, [], {
      ownedSnapshot: true,
    });
    expect(subclassedProjected).not.toBe(subclassed);
    expect(subclassedProjected.extra).not.toBe(customArray);
    expect(Array.isArray(subclassedProjected.extra)).toBe(true);
    expect(subclassedProjected.extra).toEqual([1, 2]);
    expect(subclassedProjected.extra).not.toBeInstanceOf(CustomArray);
  });

  it('keeps shared references intact in owned snapshots', () => {
    const shared = { path: `${privateSession}/shared.ts` };
    const input = {
      info: { id: 'ses_shared' },
      messages: [{ info: shared }, { info: shared }],
    };
    const projected = projectPublicSharedSnapshot(input, [{ directory: privateSession }], {
      ownedSnapshot: true,
    });
    expect(projected).not.toBe(input);
    expect(projected.messages[0]?.info).toBe(projected.messages[1]?.info);
    expect(projected.messages[0]?.info.path).toBe(`${PUBLIC_SHARED_WORKSPACE_DIRECTORY}/shared.ts`);
  });

  it('handles cyclic owned snapshot graphs without recursing forever', () => {
    const input: {
      info: { id: string; directory: string };
      messages: [];
      self?: unknown;
    } = {
      info: { id: 'ses_cycle', directory: privateSession },
      messages: [],
    };
    input.self = input;
    const projected = projectPublicSharedSnapshot(input, [], { ownedSnapshot: true });
    expect(projected).not.toBe(input);
    expect(projected.info.directory).toBe(PUBLIC_SHARED_WORKSPACE_DIRECTORY);
    expect(projected.self).toBe(projected);
  });
});
