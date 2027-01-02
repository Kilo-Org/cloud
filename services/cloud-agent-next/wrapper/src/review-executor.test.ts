import { it, expect, afterEach, spyOn } from 'bun:test';
import { rejects } from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  truncateSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { executeReview, reviewExecutable } from './review-executor';

const gh = {
  platform: 'github',
  owner: 'o',
  repo: 'r',
  pullNumber: 7,
  head: 'a'.repeat(40),
} as const;
const gl = { platform: 'gitlab', projectPath: 'o/r', mrIid: 7, noteId: 31 } as const;
const review = {
  event: 'COMMENT',
  commit_id: gh.head,
  comments: [{ path: 'file', line: 1, side: 'RIGHT', body: '`example` $(id) --method' }],
};
const write = (endpoint: string, value: unknown) =>
  `${endpoint} --input - << 'JSON'\n${JSON.stringify(value)}\nJSON`;
const reviews = 'gh api repos/o/r/pulls/7/reviews';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function workspace() {
  const root = mkdtempSync('/tmp/review-work-');
  roots.push(root);
  writeFileSync(root + '/file', 'two\none\n');
  return root;
}
function git(cwd: string, ...args: string[]) {
  return execFileSync(
    reviewExecutable('git'),
    ['-c', 'user.name=Review', '-c', 'user.email=review@example.invalid', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        PATH: '/usr/bin:/bin:/usr/local/bin',
      },
    }
  ).trim();
}
it('runs direct argv, pipes only validated reads and isolates Git config', async () => {
  const root = workspace();
  git(root, 'init', '-q');
  git(root, 'add', 'file');
  git(root, 'config', 'core.fsmonitor', 'touch marker');
  writeFileSync(root + '/.git/ignored', '[remote "origin"]\nurl = a\nurl = b\n');
  git(root, 'config', 'include.path', 'ignored');
  for (const [command, stdout] of [
    ['cat file | sort | head -1', 'one\n'],
    ['sed -n 2p file', 'one\n'],
    ["awk '{print $1}' file", 'two\none\n'],
    ['git ls-files', 'file\n'],
    ['git status --porcelain', 'A  file\n'],
    ['grep -rn two file', '1:two\n'],
    ['grep -rn two file | tail -1 | wc -l', '1\n'],
    ['find . -name file', './file\n'],
    ["echo 'a; touch marker'", 'a; touch marker\n'],
  ])
    expect(await executeReview(command, { root }), command).toEqual({
      stdout,
      stderr: '',
      code: 0,
    });
  symlinkSync('/etc/passwd', root + '/link');
  for (const command of [
    'cat link',
    'cat file | sed -i 1p file',
    'git -c color.ui=true status',
    'rg --pre cat file',
    'git diff --output=marker',
    'find . -exec touch marker',
    'git branch new',
    'git pull',
    'git status; touch marker',
  ])
    await rejects(executeReview(command, { root }), command);
  await rejects(executeReview('ls', { root, cwd: '..' }));
  expect(readdirSync(root).sort()).toEqual(['.git', 'file', 'link']);
  expect(readFileSync(root + '/file', 'utf8')).toBe('two\none\n');
  writeFileSync(root + '/large', 'a'.repeat(1100000));
  await rejects(executeReview('cat large', { root }), /limit/);
});
it('filters only upstream lines with piped grep, even with -rn', async () => {
  const root = workspace();
  writeFileSync(root + '/other', 'one more match\n');
  expect((await executeReview('cat file | grep one', { root })).stdout).toBe('one\n');
  expect((await executeReview('cat file | grep -rn one', { root })).stdout).toBe('2:one\n');
  await rejects(executeReview('cat file | grep one other', { root }));
  await rejects(executeReview('cat file | grep -r one', { root }));
});
it('returns normal tool errors for missing workspace operands', async () => {
  const root = workspace();
  for (const [command, code, missing] of [
    ['cat missing.txt', 1, 'missing.txt'],
    ['grep foo missing-dir', 2, 'missing-dir'],
    ['cat absent/dir/file', 1, 'absent/dir/file'],
  ] as const) {
    const result = await executeReview(command, { root });
    expect(result.code).toBe(code);
    expect(result.stderr).toContain(`${missing}: No such file or directory`);
  }
});
it('refuses missing operands beyond the workspace and through links', async () => {
  const root = workspace();
  const outside = workspace();
  symlinkSync(outside, root + '/link');
  symlinkSync(outside + '/absent', root + '/dangling');
  for (const path of ['link/absent', 'dangling', 'dangling/missing', '../outside', '.git/missing'])
    await rejects(executeReview(`cat ${path}`, { root }));
  await rejects(executeReview('cat file', { root, cwd: 'absent' }), /Outside review workspace/);
});
it.if(Bun.which('rg', { PATH: '/usr/bin:/bin:/usr/local/bin' }) !== null)(
  'searches with ripgrep when installed in a trusted directory',
  async () => {
    expect(await executeReview('rg -n two file', { root: workspace() })).toEqual({
      stdout: '1:two\n',
      stderr: '',
      code: 0,
    });
  }
);
it('reports a missing trusted executable before spawning', () => {
  expect(() => reviewExecutable('missing-review-tool')).toThrow(
    'Review executable not found in trusted directories: missing-review-tool'
  );
});
it('distinguishes a timeout from a completed search with no match', async () => {
  const root = workspace();
  expect((await executeReview('grep -rn absent file', { root })).code).toBe(1);
  // Counting words must scan the entire sparse file, not just stat its size.
  truncateSync(root + '/file', 128 * 1024 * 1024);
  await rejects(
    executeReview('wc -w file', { root, timeoutMs: 1 }),
    /terminated by signal SIGKILL/
  );
});
it('diffs only the literal quoted route after --', async () => {
  const root = workspace();
  git(root, 'init', '-q');
  const route = 'app/(app)/[id]/page name.tsx';
  const other = 'app/(app)/i/page name.tsx';
  for (const file of [route, other]) {
    mkdirSync(root + '/' + file.slice(0, file.lastIndexOf('/')), { recursive: true });
    writeFileSync(root + '/' + file, 'original\n');
  }
  git(root, 'add', 'app');
  git(root, 'commit', '-qm', 'base');
  writeFileSync(root + '/' + route, 'literal\n');
  writeFileSync(root + '/' + other, 'unrelated\n');
  const diff = await executeReview(`git diff HEAD -- '${route}'`, { root });
  expect(diff.code).toBe(0);
  expect(diff.stdout).toContain('+literal');
  expect(diff.stdout).not.toContain('unrelated');
});
it('fetches missing base blobs only from the pinned promisor in an isolated Git directory', async () => {
  const source = workspace();
  git(source, 'init', '-q');
  git(source, 'add', 'file');
  git(source, 'commit', '-qm', 'base');
  const baseBlob = git(source, 'rev-parse', 'HEAD:file');
  writeFileSync(source + '/file', 'changed\n');
  git(source, 'commit', '-qam', 'head');
  const bare = source + '/origin.git';
  git(source, 'clone', '-q', '--bare', '.', bare);
  git(bare, 'config', 'uploadpack.allowFilter', 'true');
  for (const [command, expected] of [
    ['git diff HEAD~1...HEAD', '-two'],
    ['git diff --stat HEAD~1', '2 deletions(-)'],
    ['git show HEAD', '-two'],
    ['git log --stat -2', '2 deletions(-)'],
  ]) {
    const root = mkdtempSync(source + '/clone-');
    git(source, 'clone', '-q', '--filter=blob:none', pathToFileURL(bare).href, root);
    const missing = () => git(root, 'rev-list', '--objects', '--missing=print', 'HEAD');
    expect(missing()).toContain(`?${baseBlob}`);
    await rejects(executeReview(command, { root }), /Invalid review promisor URL/);
    const result = await executeReview(command, { root, localPromisorForTest: bare });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout, command).toContain(expected);
    expect(missing()).not.toContain(`?${baseBlob}`);
  }
});
it('refuses non-HTTPS and credential-bearing promisor URLs', async () => {
  const root = workspace();
  git(root, 'init', '-q');
  git(root, 'config', 'remote.origin.promisor', 'true');
  git(root, 'config', 'remote.origin.partialclonefilter', 'blob:none');
  for (const url of [
    'ext::other',
    'ssh://example.invalid/repo',
    'git://example.invalid/repo',
    'http://example.invalid/repo',
    'https://user@example.invalid/repo',
    'https://example.invalid/repo\n[core]',
  ]) {
    git(root, 'config', 'remote.origin.url', url);
    await rejects(executeReview('git status', { root }), /Invalid review promisor URL/);
  }
});
it('keeps the next page readable when the first page deadline expires', async () => {
  const first = new AbortController();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      if (new URL(req.url).searchParams.get('page') === '1')
        return Response.json([1], { headers: { 'x-next-page': '2' } });
      first.abort();
      return Response.json([2]);
    },
  });
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValueOnce(first.signal);
  try {
    const result = await executeReview(`${reviews} --paginate`, {
      root: workspace(),
      target: gh,
      forge: { origin: server.url.origin },
    });
    expect(result.stdout).toBe('[1]\n[2]');
    expect(timeout.mock.calls).toEqual([[20_000], [20_000]]);
  } finally {
    timeout.mockRestore();
    await server.stop(true);
  }
});
it('binds reads and writes to one trusted target before any request', async () => {
  const requests: unknown[] = [];
  const root = workspace();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push([req.method, url.pathname + url.search, await req.text()]);
      if (req.headers.get('Accept') === 'application/vnd.github.diff')
        return new Response('diff --git a/file b/file');
      if (url.search)
        return Response.json([{ id: Number(url.searchParams.get('page')) }], {
          headers:
            url.searchParams.get('page') === '1'
              ? { link: '<https://example.invalid/>; rel="next"' }
              : {},
        });
      return Response.json({ id: 42, head: { sha: gh.head } });
    },
  });
  try {
    const forge = { origin: server.url.origin };
    const github = { root, forge, target: gh };
    const gitlab = { root, forge, target: gl };
    for (const command of [
      write(reviews.replace('/r/', '/wrong/'), review),
      write(reviews.replace('/7/', '/8/'), review),
      write(reviews.replace('/o/', '/other/'), review),
      write(reviews, { ...review, event: 'APPROVE' }),
      write(reviews, { ...review, event: 'REQUEST_CHANGES' }),
      write(reviews, { ...review, commit_id: 'b'.repeat(40) }),
      write(reviews, { ...review, comments: [{ ...review.comments[0], position: 1 }] }),
      write('gh api repos/o/r/issues/7/comments', { body: 'summary' }),
      write(reviews + ' --method POST', review),
      reviews + ' --method POST',
      reviews + ' | cat file',
      'gh api repos/x/r/pulls/7',
      'gh api repos/o/r/pulls/9',
      'gh pr diff 8 --name-only',
      'gh pr diff 8',
      'gh pr diff 7 --color always',
      'gh pr view 7 --repo wrong/r --json headRefOid',
    ])
      await rejects(executeReview(command, github), command);
    const mr = 'projects/o%2Fr/merge_requests/7';
    await rejects(executeReview('glab mr view 8 --comments', gitlab));
    await rejects(executeReview('glab mr view 7 --comments --web', gitlab));
    const note = { body: '<!-- kilo-review -->\nsummary' };
    for (const path of [mr.replace('o%2Fr', 'x%2Fr'), mr.replace('/7', '/8')])
      await rejects(executeReview(write(`glab api --method POST ${path}/notes`, note), gitlab));
    expect(requests).toEqual([]);
    expect((await executeReview('gh pr diff 7', github)).stdout).toBe('diff --git a/file b/file');
    expect((await executeReview('glab mr view 7 --comments', gitlab)).stdout).toBe(
      '[{"id":1}]\n[{"id":2}]'
    );
    expect((await executeReview('gh api repos/o/r/pulls/7', github)).stdout).toContain(gh.head);
    expect((await executeReview(reviews + " --paginate --jq '.[] | {id}'", github)).stdout).toBe(
      '{"id":1}\n{"id":2}\n'
    );
    expect((await executeReview(write(reviews, review), github)).stdout).toContain('42');
    await executeReview(write(`glab api --method POST ${mr}/notes`, note), gitlab);
    await executeReview(write(`glab api --method PUT ${mr}/notes/31`, note), gitlab);
    await executeReview(write(`glab api --method POST ${mr}/discussions`, note), gitlab);
    expect(requests).toEqual([
      ['GET', '/repos/o/r/pulls/7', ''],
      ['GET', `/api/v4/${mr}/discussions?per_page=100&page=1`, ''],
      ['GET', `/api/v4/${mr}/discussions?per_page=100&page=2`, ''],
      ['GET', '/repos/o/r/pulls/7', ''],
      ['GET', '/repos/o/r/pulls/7/reviews?per_page=100&page=1', ''],
      ['GET', '/repos/o/r/pulls/7/reviews?per_page=100&page=2', ''],
      ['POST', '/repos/o/r/pulls/7/reviews', JSON.stringify(review)],
      ['POST', `/api/v4/${mr}/notes`, JSON.stringify(note)],
      ['PUT', `/api/v4/${mr}/notes/31`, JSON.stringify(note)],
      ['POST', `/api/v4/${mr}/discussions`, JSON.stringify(note)],
    ]);
  } finally {
    await server.stop(true);
  }
});
