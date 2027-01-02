import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { immutableGit } from './commit-objects.js';
import {
  MAX_SIGNED_COMMIT_FILES,
  MAX_SIGNED_COMMIT_TOTAL_BYTES,
  collectFileChanges,
  createBatchedGitBlobReader,
  githubTokenFromCredentialRecords,
  parseGitHubRepository,
  parseRawTreeDiff,
} from './github-signed-commit.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))
  );
});

function runGit(directory: string, args: string[]): string {
  const result = Bun.spawnSync({
    cmd: ['git', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    cwd: directory,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0)
    throw new Error(`Fixture Git failed: ${args[0]}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

describe('parseGitHubRepository', () => {
  it('accepts https, ssh and scp-style github.com remotes', () => {
    expect(parseGitHubRepository('https://github.com/Kilo-Org/cloud.git')).toEqual({
      owner: 'Kilo-Org',
      repo: 'cloud',
    });
    expect(parseGitHubRepository('git@github.com:acme/widgets.git')).toEqual({
      owner: 'acme',
      repo: 'widgets',
    });
    expect(parseGitHubRepository('ssh://git@github.com/acme/widgets.git')).toEqual({
      owner: 'acme',
      repo: 'widgets',
    });
  });

  it('rejects another host and a non-repository path', () => {
    expect(parseGitHubRepository('https://gitlab.com/acme/widgets.git')).toBeNull();
    expect(parseGitHubRepository('https://github.com/acme/widgets/extra')).toBeNull();
    expect(parseGitHubRepository('git://github.com/acme/widgets.git')).toBeNull();
    expect(parseGitHubRepository('')).toBeNull();
  });
});

describe('githubTokenFromCredentialRecords', () => {
  const repository = { owner: 'Kilo-Org', repo: 'cloud' };
  const record = (lines: string[]): string => `${lines.join('\n')}\n`;

  it('answers a single host record', () => {
    const content = record([
      'protocol=https',
      'host=github.com',
      'username=x-access-token',
      'password=host-alias',
    ]);
    expect(githubTokenFromCredentialRecords(content, repository)).toBe('host-alias');
  });

  it('answers the path-qualified record of a multi-repository workspace', () => {
    const content = [
      record([
        'protocol=https',
        'host=github.com',
        'path=acme/other',
        'username=x-access-token',
        'password=other-alias',
      ]),
      record([
        'protocol=https',
        'host=github.com',
        'path=Kilo-Org/cloud',
        'username=x-access-token',
        'password=cloud-alias',
      ]),
    ].join('\n');
    expect(githubTokenFromCredentialRecords(content, repository)).toBe('cloud-alias');
  });

  it('fails closed when the host has no record for the repository', () => {
    const content = [
      record([
        'protocol=https',
        'host=github.com',
        'path=acme/other',
        'username=x-access-token',
        'password=other-alias',
      ]),
      record([
        'protocol=https',
        'host=github.com',
        'path=acme/third',
        'username=x-access-token',
        'password=third-alias',
      ]),
    ].join('\n');
    expect(githubTokenFromCredentialRecords(content, repository)).toBeUndefined();
  });

  it('ignores a malformed record', () => {
    const content = record([
      'protocol=https',
      'host=github.com',
      'username=x-access-token',
      'unexpected=value',
      'password=host-alias',
    ]);
    expect(githubTokenFromCredentialRecords(content, repository)).toBeUndefined();
  });

  const helper = join(import.meta.dir, '../../scripts/kilo-git-credential');

  async function queryHelper(
    content: string,
    queryPath: string | undefined
  ): Promise<string | undefined> {
    const home = await mkdtemp(join(tmpdir(), 'signed-commit-credential-'));
    directories.push(home);
    const recordDirectory = join(home, '.local/share/kilo/cloud-agent');
    await mkdir(recordDirectory, { recursive: true });
    await writeFile(join(recordDirectory, 'git-credentials'), content, { mode: 0o600 });
    const query = [
      'protocol=https',
      'host=github.com',
      ...(queryPath === undefined ? [] : [`path=${queryPath}`]),
      '',
      '',
    ].join('\n');
    const output = execFileSync('sh', [helper, 'get'], {
      input: query,
      env: { PATH: process.env.PATH, SESSION_HOME: home },
      encoding: 'utf8',
    });
    return /^password=(.*)$/m.exec(output)?.[1];
  }

  it.each([
    {
      name: 'a matching path-qualified record with a trailing .git suffix',
      content: record([
        'protocol=https',
        'host=github.com',
        'path=Kilo-Org/cloud.git',
        'username=x-access-token',
        'password=cloud-alias',
      ]),
      queryPath: 'Kilo-Org/cloud',
      expected: 'cloud-alias',
    },
    {
      name: 'a case-mismatched path',
      content: record([
        'protocol=https',
        'host=github.com',
        'path=kilo-org/cloud',
        'username=x-access-token',
        'password=cloud-alias',
      ]),
      queryPath: 'Kilo-Org/cloud',
      expected: undefined,
    },
    {
      name: 'a slash-padded path',
      content: record([
        'protocol=https',
        'host=github.com',
        'path=/Kilo-Org/cloud/',
        'username=x-access-token',
        'password=cloud-alias',
      ]),
      queryPath: 'Kilo-Org/cloud',
      expected: undefined,
    },
    {
      name: 'an empty username',
      content: record([
        'protocol=https',
        'host=github.com',
        'path=Kilo-Org/cloud',
        'username=',
        'password=cloud-alias',
      ]),
      queryPath: 'Kilo-Org/cloud',
      expected: undefined,
    },
    {
      name: 'a missing username',
      content: record([
        'protocol=https',
        'host=github.com',
        'path=Kilo-Org/cloud',
        'password=cloud-alias',
      ]),
      queryPath: 'Kilo-Org/cloud',
      expected: undefined,
    },
    {
      name: 'a malformed record',
      content: record([
        'protocol=https',
        'host=github.com',
        'path=Kilo-Org/cloud',
        'username=x-access-token',
        'password=cloud-alias',
        'unexpected=value',
      ]),
      queryPath: 'Kilo-Org/cloud',
      expected: undefined,
    },
    {
      name: 'a host record set without this repository',
      content: [
        record([
          'protocol=https',
          'host=github.com',
          'path=acme/other',
          'username=x-access-token',
          'password=other-alias',
        ]),
        record([
          'protocol=https',
          'host=github.com',
          'path=acme/third',
          'username=x-access-token',
          'password=third-alias',
        ]),
      ].join('\n'),
      queryPath: 'Kilo-Org/cloud',
      expected: undefined,
    },
    {
      name: 'ambiguous path-qualified matches',
      content: [
        record([
          'protocol=https',
          'host=github.com',
          'path=Kilo-Org/cloud',
          'username=x-access-token',
          'password=one-alias',
        ]),
        record([
          'protocol=https',
          'host=github.com',
          'path=Kilo-Org/cloud.git',
          'username=x-access-token',
          'password=two-alias',
        ]),
      ].join('\n'),
      queryPath: 'Kilo-Org/cloud',
      expected: undefined,
    },
    {
      name: 'a legacy host record',
      content: record([
        'protocol=https',
        'host=github.com',
        'username=x-access-token',
        'password=host-alias',
      ]),
      queryPath: undefined,
      expected: 'host-alias',
    },
  ])('matches the credential helper for $name', async ({ content, queryPath, expected }) => {
    const fromHelper = await queryHelper(content, queryPath);
    expect(githubTokenFromCredentialRecords(content, repository)).toBe(fromHelper);
    expect(fromHelper).toBe(expected);
  });
});

describe('parseRawTreeDiff', () => {
  const modify = (path: string): string =>
    `:100644 100644 ${'1'.repeat(40)} ${'2'.repeat(40)} M\0${path}\0`;

  it('reads added, modified and deleted paths', () => {
    const raw = [
      `:100644 100644 ${'1'.repeat(40)} ${'2'.repeat(40)} M\0dir/file.ts\0`,
      `:000000 100644 ${'0'.repeat(40)} ${'3'.repeat(40)} A\0new.ts\0`,
      `:100644 000000 ${'4'.repeat(40)} ${'0'.repeat(40)} D\0gone.ts\0`,
    ].join('');
    expect(parseRawTreeDiff(Buffer.from(raw))).toEqual([
      {
        oldMode: '100644',
        newMode: '100644',
        newSha: '2'.repeat(40),
        status: 'M',
        path: 'dir/file.ts',
      },
      { oldMode: '000000', newMode: '100644', newSha: '3'.repeat(40), status: 'A', path: 'new.ts' },
      {
        oldMode: '100644',
        newMode: '000000',
        newSha: '0'.repeat(40),
        status: 'D',
        path: 'gone.ts',
      },
    ]);
  });

  it('rejects a path outside the raw format', () => {
    expect(parseRawTreeDiff(Buffer.from(`not-a-header\0${modify('x')}`))).toBeNull();
  });
});

describe('collectFileChanges', () => {
  const contents = Buffer.from('binary\0content\n');

  it('reads a file body as base64', async () => {
    const collected = await collectFileChanges({
      changes: [
        {
          oldMode: '100644',
          newMode: '100644',
          newSha: '5'.repeat(40),
          status: 'M',
          path: 'a.bin',
        },
      ],
      readSize: async () => contents.length,
      readBlob: async () => contents,
    });
    expect(collected).toEqual({
      kind: 'ok',
      additions: [{ path: 'a.bin', contents: contents.toString('base64') }],
      deletions: [],
    });
  });

  it('rejects a submodule and a file mode change', async () => {
    const submodule = await collectFileChanges({
      changes: [
        {
          oldMode: '000000',
          newMode: '160000',
          newSha: '6'.repeat(40),
          status: 'A',
          path: 'vendor/lib',
        },
      ],
      readSize: async () => 1,
      readBlob: async () => contents,
    });
    expect(submodule.kind).toBe('unavailable');

    const modeChange = await collectFileChanges({
      changes: [
        {
          oldMode: '100644',
          newMode: '100755',
          newSha: '7'.repeat(40),
          status: 'M',
          path: 'run.sh',
        },
      ],
      readSize: async () => 1,
      readBlob: async () => contents,
    });
    expect(modeChange.kind).toBe('unavailable');
  });

  it('returns unavailable (never unsigned fallback) when total bytes exceed the 4 MiB signed-commit cap', async () => {
    const oversized = await collectFileChanges({
      changes: [
        {
          oldMode: '000000',
          newMode: '100644',
          newSha: '8'.repeat(40),
          status: 'A',
          path: 'large.bin',
        },
      ],
      readSize: async () => MAX_SIGNED_COMMIT_TOTAL_BYTES + 1,
      readBlob: async () => Buffer.alloc(0),
    });
    expect(oversized).toEqual({
      kind: 'unavailable',
      reason: 'a changed file is too large for one signed commit request',
    });

    const halfPlusOne = Math.floor(MAX_SIGNED_COMMIT_TOTAL_BYTES / 2) + 1;
    const multiFileOversized = await collectFileChanges({
      changes: [
        {
          oldMode: '000000',
          newMode: '100644',
          newSha: '9'.repeat(40),
          status: 'A',
          path: 'part1.bin',
        },
        {
          oldMode: '000000',
          newMode: '100644',
          newSha: 'a'.repeat(40),
          status: 'A',
          path: 'part2.bin',
        },
      ],
      readSize: async () => halfPlusOne,
      readBlob: async (_sha, size) => Buffer.alloc(size),
    });
    expect(multiFileOversized).toEqual({
      kind: 'unavailable',
      reason: 'the change set is too large for one signed commit request',
    });
  });

  it('validates file count and modes before reading any blob sizes or bodies', async () => {
    let reads = 0;
    const oversized = await collectFileChanges({
      changes: Array.from({ length: MAX_SIGNED_COMMIT_FILES + 1 }, (_, index) => ({
        oldMode: '000000',
        newMode: '100644',
        newSha: index.toString(16).padStart(40, '0'),
        status: 'A',
        path: `file-${index}.txt`,
      })),
      readSize: async () => {
        reads += 1;
        return 1;
      },
      readBlob: async () => {
        reads += 1;
        return contents;
      },
    });
    expect(oversized).toEqual({
      kind: 'unavailable',
      reason: 'the change set is too large for one signed commit request',
    });
    expect(reads).toBe(0);

    const submoduleAfterFile = await collectFileChanges({
      changes: [
        {
          oldMode: '000000',
          newMode: '100644',
          newSha: 'b'.repeat(40),
          status: 'A',
          path: 'ok.txt',
        },
        {
          oldMode: '000000',
          newMode: '160000',
          newSha: 'c'.repeat(40),
          status: 'A',
          path: 'vendor/lib',
        },
      ],
      readSize: async () => {
        reads += 1;
        return 1;
      },
      readBlob: async () => {
        reads += 1;
        return contents;
      },
    });
    expect(submoduleAfterFile.kind).toBe('unavailable');
    expect(reads).toBe(0);
  });

  it('performs no reads for empty or deletion-only sets and accounts duplicate SHAs', async () => {
    let sizeCalls = 0;
    let blobCalls = 0;
    const readSizes = async (shas: readonly string[]) => {
      sizeCalls += 1;
      return new Map(shas.map(sha => [sha, 1]));
    };
    const readBlobs = async (shas: readonly string[]) => {
      blobCalls += 1;
      return new Map(shas.map(sha => [sha, contents]));
    };

    const deletionOnly = await collectFileChanges({
      changes: [
        {
          oldMode: '100644',
          newMode: '000000',
          newSha: '0'.repeat(40),
          status: 'D',
          path: 'gone.ts',
        },
      ],
      readSizes,
      readBlobs,
    });
    expect(deletionOnly).toEqual({
      kind: 'ok',
      additions: [],
      deletions: [{ path: 'gone.ts' }],
    });
    expect(sizeCalls).toBe(0);
    expect(blobCalls).toBe(0);

    const halfPlusOne = Math.floor(MAX_SIGNED_COMMIT_TOTAL_BYTES / 2) + 1;
    let requestedShas: string[] = [];
    const duplicateOversized = await collectFileChanges({
      changes: [
        {
          oldMode: '000000',
          newMode: '100644',
          newSha: 'd'.repeat(40),
          status: 'A',
          path: 'copy-1.bin',
        },
        {
          oldMode: '000000',
          newMode: '100644',
          newSha: 'd'.repeat(40),
          status: 'A',
          path: 'copy-2.bin',
        },
      ],
      readSizes: async shas => {
        requestedShas = [...shas];
        return new Map(shas.map(sha => [sha, halfPlusOne]));
      },
      readBlobs: async () => {
        blobCalls += 1;
        return new Map();
      },
    });
    expect(requestedShas).toEqual(['d'.repeat(40)]);
    expect(duplicateOversized).toEqual({
      kind: 'unavailable',
      reason: 'the change set is too large for one signed commit request',
    });
    expect(blobCalls).toBe(0);
  });
});

describe('createBatchedGitBlobReader', () => {
  it('rejects malformed, mismatched and non-blob batch responses', async () => {
    const sha = 'e'.repeat(40);
    const missing = createBatchedGitBlobReader(async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
      stdoutBytes: Buffer.from(`${sha} missing\n`),
    }));
    expect((await missing.readSizes([sha])).get(sha)).toBeUndefined();

    const mismatched = createBatchedGitBlobReader(async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
      stdoutBytes: Buffer.from(`${'f'.repeat(40)} blob 1\nx\n`),
    }));
    expect((await mismatched.readBlobs([sha])).get(sha)).toBeUndefined();

    const unframed = createBatchedGitBlobReader(async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
      stdoutBytes: Buffer.from(`${sha} blob 1\nx`),
    }));
    expect((await unframed.readBlobs([sha])).get(sha)).toBeUndefined();

    const commitObject = createBatchedGitBlobReader(async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
      stdoutBytes: Buffer.from(`${sha} commit 1\n`),
    }));
    expect((await commitObject.readSizes([sha])).get(sha)).toBeUndefined();
  });

  it('reads binary, empty and duplicate blobs from a real repository in two cat-file calls', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'signed-commit-'));
    directories.push(directory);
    runGit(directory, ['init', '-b', 'work']);
    const binary = Buffer.from([0x00, 0x0a, 0xff, 0xfe, 0x00, 0x41, 0x0a]);
    await writeFile(join(directory, 'binary.bin'), binary);
    await writeFile(join(directory, 'duplicate.bin'), binary);
    await writeFile(join(directory, 'empty.bin'), Buffer.alloc(0));
    runGit(directory, ['add', '-A']);
    runGit(directory, ['commit', '-m', 'fixtures']);

    const shaOf = (path: string): string => runGit(directory, ['rev-parse', `HEAD:${path}`]).trim();
    const binarySha = shaOf('binary.bin');
    const emptySha = shaOf('empty.bin');
    const changes = [
      {
        oldMode: '000000',
        newMode: '100644',
        newSha: binarySha,
        status: 'A',
        path: 'binary.bin',
      },
      {
        oldMode: '000000',
        newMode: '100644',
        newSha: binarySha,
        status: 'A',
        path: 'duplicate.bin',
      },
      {
        oldMode: '000000',
        newMode: '100644',
        newSha: emptySha,
        status: 'A',
        path: 'empty.bin',
      },
      {
        oldMode: '100644',
        newMode: '000000',
        newSha: '0'.repeat(40),
        status: 'D',
        path: 'deleted.txt',
      },
    ];

    let catFileCalls = 0;
    const local = (args: string[], extra: Parameters<typeof immutableGit>[2] = {}) => {
      if (args[0] === 'cat-file') catFileCalls += 1;
      return immutableGit(directory, args, { timeoutMs: 5_000, ...extra });
    };
    const reader = createBatchedGitBlobReader(local);
    const collected = await collectFileChanges({
      changes,
      readSizes: shas => reader.readSizes(shas),
      readBlobs: shas => reader.readBlobs(shas),
    });
    expect(collected).toEqual({
      kind: 'ok',
      additions: [
        { path: 'binary.bin', contents: binary.toString('base64') },
        { path: 'duplicate.bin', contents: binary.toString('base64') },
        { path: 'empty.bin', contents: '' },
      ],
      deletions: [{ path: 'deleted.txt' }],
    });
    expect(catFileCalls).toBe(2);
  });
});
