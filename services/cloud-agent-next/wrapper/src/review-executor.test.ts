import { it, expect, afterEach } from 'bun:test';
import { rejects } from 'node:assert/strict';
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { executeReview } from './review-executor';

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
it('runs direct argv, pipes only validated reads and isolates Git config', async () => {
  const root = workspace();
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: root });
  git('init', '-q');
  git('add', 'file');
  git('config', 'core.fsmonitor', 'touch marker');
  for (const [command, stdout] of [
    ['cat file | sort | head -1', 'one\n'],
    ['sed -n 2p file', 'one\n'],
    ["awk '{print $1}' file", 'two\none\n'],
    ['git ls-files', 'file\n'],
    ['git status --porcelain', 'A  file\n'],
    ['rg -n two file', '1:two\n'],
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
it('binds reads and writes to one trusted target before any request', async () => {
  const requests: unknown[] = [];
  const root = workspace();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push([req.method, url.pathname + url.search, await req.text()]);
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
      'gh pr view 7 --repo wrong/r --json headRefOid',
    ])
      await rejects(executeReview(command, github), command);
    const mr = 'projects/o%2Fr/merge_requests/7';
    const note = { body: '<!-- kilo-review -->\nsummary' };
    for (const path of [mr.replace('o%2Fr', 'x%2Fr'), mr.replace('/7', '/8')])
      await rejects(executeReview(write(`glab api --method POST ${path}/notes`, note), gitlab));
    expect(requests).toEqual([]);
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
