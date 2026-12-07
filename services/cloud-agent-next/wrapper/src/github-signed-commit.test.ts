import { describe, expect, it } from 'bun:test';
import {
  MAX_SIGNED_COMMIT_TOTAL_BYTES,
  collectFileChanges,
  githubTokenFromCredentialRecords,
  parseGitHubRepository,
  parseRawTreeDiff,
} from './github-signed-commit.js';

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
});
