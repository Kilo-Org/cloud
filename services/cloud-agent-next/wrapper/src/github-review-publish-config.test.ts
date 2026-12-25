import { describe, expect, it } from 'bun:test';

import {
  buildCommandGuardBashPermissions,
  getCommandGuardPolicy,
  resolveCommandGuardBashPermission,
} from '../../src/session/command-guard.js';
import {
  applyGitHubReviewPublishConfig,
  buildGitHubReviewBashRules,
} from './github-review-publish-config.js';

/** Production order: the worker guard map, then the appended review rules. */
function reviewBashPermissions(): Record<string, string> {
  const policy = getCommandGuardPolicy('code-review', 'github');
  if (!policy) throw new Error('Missing code-review command guard policy');
  const composed = buildCommandGuardBashPermissions(policy);
  const rules = buildGitHubReviewBashRules();
  for (const key of Object.keys(rules)) delete composed[key];
  return Object.assign(composed, rules);
}

const COMMENT_WRITE_COMMANDS: { label: string; command: string }[] = [
  { label: 'issue comment subcommand', command: 'gh issue comment' },
  { label: 'issue comment with arguments', command: 'gh issue comment 42 --body reviewed' },
  {
    label: 'issue comment edit-last form',
    command: 'gh issue comment --body reviewed --edit-last',
  },
  { label: 'pull request comment subcommand', command: 'gh pr comment' },
  { label: 'pull request comment with arguments', command: 'gh pr comment 42 --body reviewed' },
  {
    label: 'comment create with a field flag',
    command: 'gh api repos/acme/widgets/issues/42/comments -f body=reviewed',
  },
  {
    label: 'comment update with the patch method',
    command: 'gh api repos/acme/widgets/issues/comments/9 -X PATCH -f body=reviewed',
  },
  {
    label: 'comment create with the method before the endpoint',
    command: 'gh api -X POST repos/acme/widgets/issues/42/comments -f body=reviewed',
  },
  {
    label: 'comment create from stdin',
    command: 'gh api repos/acme/widgets/issues/42/comments --input -',
  },
  {
    label: 'comment create with a wrapper prefix',
    command: 'env REVIEW_MODE=1 gh api repos/acme/widgets/issues/42/comments -f body=reviewed',
  },
  {
    label: 'comment create whose flag is the first argument after a wrapper prefix',
    command: 'env REVIEW_MODE=1 gh api -f body=reviewed repos/acme/widgets/issues/42/comments',
  },
  {
    label: 'comment create whose flag follows other flags after a wrapper prefix',
    command:
      'env REVIEW_MODE=1 gh api -X POST -f body=reviewed repos/acme/widgets/issues/42/comments',
  },
  {
    label: 'comment create with the field value attached to its flag',
    command: 'gh api repos/acme/widgets/issues/42/comments -fbody=reviewed',
  },
  {
    label: 'comment create from stdin after a wrapper prefix',
    command: 'env REVIEW_MODE=1 gh api --input - repos/acme/widgets/issues/42/comments',
  },
  {
    label: 'graphql request carrying a mutation',
    command: "gh api graphql -f query='mutation { addComment(input: {}) { comment { id } } }'",
  },
  {
    label: 'graphql request with the query first',
    command:
      "gh api -f query='mutation { addComment(input: {}) { comment { id } } }' graphql --input -",
  },
  { label: 'graphql request from stdin', command: 'gh api graphql --input -' },
  { label: 'graphql request from a file', command: 'gh api graphql -F query=@summary.graphql' },
  {
    label: 'graphql request built by substitution',
    command: `gh api graphql -f query="$(cat /tmp/review.graphql)"`,
  },
  {
    label: 'graphql request built from a short read',
    command: `gh api graphql -f query="$(< /tmp/review.graphql)"`,
  },
  {
    label: 'two commands writing a request file and posting it',
    command: `echo 'mutation { addComment(input: {}) { comment { id } } }' > /tmp/q.graphql && gh api graphql -f query="$(cat /tmp/q.graphql)"`,
  },
  {
    label: 'graphql request with a wrapper prefix',
    command:
      "env REVIEW_MODE=1 gh api graphql -f query='mutation { addComment(input: {}) { comment { id } } }'",
  },
  {
    label: 'comment write after an inline review write',
    command:
      'gh api repos/acme/widgets/pulls/42/reviews --input - && gh pr comment 42 --body reviewed',
  },
  {
    label: 'graphql request with a header before the endpoint',
    command: `gh api -H 'Accept: application/json' graphql -f query='mutation { addComment(input: {}) { comment { id } } }'`,
  },
  {
    label: 'graphql request from stdin after a method flag',
    command: 'gh api --method POST graphql --input /tmp/q.json',
  },
  {
    label: 'comment write before an inline review write',
    command:
      'gh api repos/acme/widgets/issues/42/comments -f body=reviewed && gh api repos/acme/widgets/pulls/42/reviews --input -',
  },
  {
    label: 'graphql request written to the endpoint path',
    command: `gh api /graphql -f query='mutation { addComment(input: {}) { comment { id } } }'`,
  },
  {
    label: 'graphql request after a shell prefix',
    command: `REVIEW=1 sh -c 'gh api graphql -f query="$(cat /tmp/q.graphql)"'`,
  },
  {
    label: 'comment create with a bundled short write flag after the endpoint',
    command: 'gh api repos/acme/widgets/issues/42/comments -iX POST',
  },
  {
    label: 'comment create with a bundled short write flag before the endpoint',
    command: 'gh api -if body=reviewed repos/acme/widgets/issues/42/comments',
  },
  {
    label: 'comment update with a bundled field flag',
    command: 'gh api repos/acme/widgets/issues/comments/9 -sF body=@review.json',
  },
  {
    label: 'comment create with a quoted method flag after the endpoint',
    command: "gh api repos/acme/widgets/issues/42/comments '-X' PATCH",
  },
  {
    label: 'comment create with a quoted field flag before the endpoint',
    command: 'gh api "-f" body=reviewed repos/acme/widgets/issues/42/comments',
  },
  {
    label: 'comment update with a backslash-escaped long flag',
    command: 'gh api repos/acme/widgets/issues/comments/9 \\--method PATCH',
  },
  {
    label: 'comment create with a backslash-escaped short flag',
    command: 'gh api repos/acme/widgets/issues/42/comments -\\X PATCH',
  },
  {
    label: 'comment create with a backslash-escaped field flag',
    command: 'gh api repos/acme/widgets/issues/42/comments \\-f body=reviewed',
  },
  {
    label: 'comment create with a quote-split input flag',
    command: "gh api repos/acme/widgets/issues/42/comments --i'nput' -",
  },
  {
    label: 'comment create with a double-quote-split input flag',
    command: 'gh api repos/acme/widgets/issues/42/comments --in"put" -',
  },
  {
    label: 'comment create with a backslash-split input flag',
    command: 'gh api repos/acme/widgets/issues/42/comments --i\\nput -',
  },
  {
    label: 'comment create with a tab before the method flag after the endpoint',
    command: 'gh api\trepos/acme/widgets/issues/42/comments\t-X PATCH',
  },
  {
    label: 'comment create with mixed whitespace before the field flag',
    command: 'gh api \t-f body=reviewed repos/acme/widgets/issues/42/comments',
  },
  {
    label: 'comment create with mixed whitespace before the input flag',
    command: 'gh api repos/acme/widgets/issues/42/comments \t--input -',
  },
  {
    label: 'comment update with a tab before a bundled flag after a wrapper prefix',
    command: 'env REVIEW_MODE=1 gh api\trepos/acme/widgets/issues/comments/9\t-sX PATCH',
  },
];

const ALLOWED_COMMANDS: { label: string; command: string }[] = [
  {
    label: 'inline review write on a repository whose path contains the graphql phrase',
    command: 'gh api repos/apollographql/apollo-server/pulls/42/reviews --input -',
  },
  {
    label: 'paginated conversation read',
    command:
      "gh api repos/acme/widgets/issues/42/comments --paginate --jq '.[] | {id,created_at,body}'",
  },
  {
    label: 'paginated inline comment read',
    command: "gh api repos/acme/widgets/pulls/42/comments --paginate --jq '.[] | {id,path,line}'",
  },
  {
    label: 'paginated review read',
    command: "gh api repos/acme/widgets/pulls/42/reviews --paginate --jq '.[] | {id,state,body}'",
  },
  {
    label: 'atomic inline review write',
    command: 'gh api repos/acme/widgets/pulls/42/reviews --input -',
  },
  {
    label: 'inline review write whose payload arrives on stdin',
    command:
      'gh api repos/apollographql/apollo-server/pulls/42/reviews --input - << \'EOF\'\n{"body":"looks good","event":"COMMENT"}\nEOF',
  },
  {
    label: 'inline review write with a body naming the endpoint',
    command:
      'gh api repos/apollographql/apollo-server/pulls/42/reviews --input - << \'EOF\'\n{"body":"the graphql schema is fine","event":"COMMENT"}\nEOF',
  },
  {
    label: 'inline review write whose payload arrives from a file',
    command: 'gh api repos/acme/widgets/pulls/42/reviews --input - < /tmp/review.json',
  },
  {
    label: 'paginated review read on a repository named after the endpoint',
    command: "gh api repos/graphql/graphql-js/pulls/42/reviews --paginate --jq '.[] | {id,state}'",
  },
  {
    label: 'paginated conversation read whose filter text carries a field flag token',
    command:
      'gh api repos/acme/widgets/issues/42/comments --paginate --jq \'.[] | select(.body | test("-f"))\'',
  },
  {
    label: 'paginated conversation read whose filter text carries the input flag token',
    command:
      'gh api repos/acme/widgets/issues/42/comments --paginate --jq \'.[] | select(.body | contains("--input"))\'',
  },
  {
    label: 'paginated conversation read with a spaced jq expression',
    command: "gh api repos/acme/widgets/issues/42/comments --paginate --jq '.[] | { id, body }'",
  },
  {
    label: 'inline review write whose heredoc prose carries flag substrings',
    command:
      'gh api repos/acme/widgets/pulls/42/reviews --input - << \'EOF\'\n{"body":"notes about --input, -f, and --method are only prose"}\nEOF',
  },
  {
    label: 'pull request view',
    command: 'gh pr view 42 --repo acme/widgets --json headRefOid,headRefName',
  },
  { label: 'pull request file list', command: 'gh pr diff 42 --repo acme/widgets --name-only' },
  { label: 'plain command', command: 'echo review-ready' },
];

describe('github review bash rules', () => {
  it.each(COMMENT_WRITE_COMMANDS)('denies the comment write form: $label', ({ command }) => {
    expect(resolveCommandGuardBashPermission(buildGitHubReviewBashRules(), command)).toBe('deny');
  });

  it.each(COMMENT_WRITE_COMMANDS)(
    'denies the write in the production map: $label',
    ({ command }) => {
      expect(resolveCommandGuardBashPermission(reviewBashPermissions(), command)).toBe('deny');
    }
  );

  it.each(ALLOWED_COMMANDS)(
    'keeps the read or inline review write allowed: $label',
    ({ command }) => {
      expect(resolveCommandGuardBashPermission(reviewBashPermissions(), command)).toBe('allow');
    }
  );

  it('renders the denies into the review session config content', () => {
    const config = applyGitHubReviewPublishConfig(
      {
        autoupdate: false,
        snapshot: false,
        provider: { kilo: { options: { apiKey: 'token' } } },
        permission: { read: 'allow', bash: reviewBashPermissions() },
        mcp: { code_review: { type: 'local', command: ['fake-publisher'] } },
      },
      '/tmp/github-review-publish-mcp'
    );
    expect(config.autoupdate).toBe(false);
    expect(config.snapshot).toBe(false);
    expect(config.provider).toEqual({ kilo: { options: { apiKey: 'token' } } });
    const permission = config.permission as Record<string, unknown>;
    expect(permission.read).toBe('allow');
    const rendered = permission.bash as Record<string, string>;
    for (const { command } of COMMENT_WRITE_COMMANDS) {
      expect(resolveCommandGuardBashPermission(rendered, command)).toBe('deny');
    }
    for (const { command } of ALLOWED_COMMANDS) {
      expect(resolveCommandGuardBashPermission(rendered, command)).toBe('allow');
    }
    expect(permission.code_review_publish_review_summary).toBe('allow');
    const mcp = config.mcp as Record<string, Record<string, unknown>>;
    expect(mcp.code_review.command).toEqual(['/tmp/github-review-publish-mcp']);
    // A Code Mode server's tools stay out of the model's tool list, and both
    // the review skill and the wrapper's publication check name the listed tool.
    expect(mcp.code_review.codemode).toBe(false);
  });

  it('keeps string and absent bash roots behind the review rules', () => {
    const stringRoot = applyGitHubReviewPublishConfig(
      { permission: { bash: 'deny' } },
      '/tmp/github-review-publish-mcp'
    );
    expect((stringRoot.permission as Record<string, unknown>).bash).toMatchObject({
      '*': 'deny',
    });
    const absentRoot = applyGitHubReviewPublishConfig({}, '/tmp/github-review-publish-mcp');
    expect((absentRoot.permission as Record<string, unknown>).bash).toMatchObject({
      '*': 'allow',
    });
  });
});
