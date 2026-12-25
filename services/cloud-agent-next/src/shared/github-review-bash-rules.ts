const SUMMARY_COMMENT_ENDPOINTS = ['repos/*/issues/*/comments', 'repos/*/issues/comments/*'];

const SUMMARY_WRITE_FLAGS = ['--method', '-X', '--input', '-f', '-F', '--field', '--raw-field'];

export const GH_API_SHORT_WRITE_FLAGS = ['X', 'f', 'F'] as const;
export const GH_API_SHORT_BUNDLE_PREFIXES = ['i', 's'] as const;

// Shared with the command guard so both permission maps deny the same
// obfuscated spellings of a mutating `gh api` flag (quote-split, escaped, or
// bundled short flags). Each token ends in a wildcard because it matches the
// rest of the flag or its attached argument.
export const GH_API_GLOBAL_WRITE_FLAG_TOKENS = [
  ...GH_API_SHORT_WRITE_FLAGS.map(flag => `-${flag}*`),
  ...GH_API_SHORT_BUNDLE_PREFIXES.flatMap(prefix => [
    `-${prefix}'*`,
    `-${prefix}"*`,
    `-${prefix}/*`,
    `-${prefix}{*`,
    ...GH_API_SHORT_WRITE_FLAGS.map(flag => `-${prefix}${flag}*`),
  ]),
  '-ii*',
  '-ss*',
  '-is*',
  '-si*',
  '--m*',
  '--f*',
  '--r*',
  '--ho*',
  "--h'*",
  '--h"*',
  '--h/*',
  "'-*",
  '"-*',
  '/-*',
  "''-*",
  "''/*",
  "''\"-*",
  '\'\'""*',
  "''\"'*",
  "''\"/*",
  "'''*",
  '""-*',
  '""/*',
  '""\'-*',
  '""\'\'*',
  '""\'"*',
  '""\'/*',
  '"""*',
  "-'*",
  '-"*',
  '-/*',
  "--'*",
  '--"*',
  '--/*',
];

export const GH_API_INPUT_FLAG_TOKENS = [
  '--inp*',
  "--i'*",
  '--i"*',
  '--i/*',
  "--in'*",
  '--in"*',
  '--in/*',
];

const REVIEW_WRITE_FLAG_TOKENS = [
  ...new Set(
    [...SUMMARY_WRITE_FLAGS, ...GH_API_GLOBAL_WRITE_FLAG_TOKENS, ...GH_API_INPUT_FLAG_TOKENS].map(
      token => token.replace(/\*+$/, '')
    )
  ),
];

// A shell separator between arguments is any run of spaces and tabs. Each
// pattern pins the last character of that run, so both a single separator and
// a mixed run (including one directly after `gh api`) are covered.
const FLAG_BOUNDARY_SEPARATORS = [' ', '\t'];

// A graphql request is denied whatever operation it carries, because the
// operation can arrive from a file or from stdin. Each rule names the endpoint
// argument of `gh api`.
const GRAPHQL_ENDPOINT_TOKENS = ['graphql', '/graphql'];

const COMMENT_SUBCOMMANDS = ['gh issue comment', 'gh pr comment'];

/**
 * Comment writes on the reviewed pull request belong to the trusted publisher.
 * The map denies every `gh` form that creates or edits a conversation comment,
 * in any flag order and regardless of a command prefix. The CLI matcher
 * anchors whole-command globs and lets the last matching pattern win, so the
 * map holds denials only: no entry here lifts a denial for a longer command
 * text. Paginated reads and inline review writes on pull review endpoints keep
 * the verdict of the command guard, which allows them.
 */
export function buildGitHubReviewBashRules(): Record<string, 'deny'> {
  const denies: Record<string, 'deny'> = {};
  for (const endpoint of SUMMARY_COMMENT_ENDPOINTS) {
    for (const sep of FLAG_BOUNDARY_SEPARATORS) {
      for (const token of REVIEW_WRITE_FLAG_TOKENS) {
        // Matched anywhere in the command text (a leading wildcard allows a
        // wrapper prefix or a surrounding command), so a write form cannot
        // move out of reach. The flag keeps its argument boundary: it is
        // either the first argument, where the `gh api` separator is the
        // boundary, or a later argument, written after a separator run. A
        // flag token quoted inside a `--jq` expression therefore keeps the
        // command-guard verdict.
        denies[`*gh api*${sep}${token}*${endpoint}*`] = 'deny';
        denies[`*gh api*${endpoint}*${sep}${token}*`] = 'deny';
      }
    }
  }
  // A pull request is an issue, so both comment subcommands reach the same
  // conversation comment.
  for (const subcommand of COMMENT_SUBCOMMANDS) {
    denies[subcommand] = 'deny';
    denies[`${subcommand} *`] = 'deny';
    denies[`*${subcommand}*`] = 'deny';
  }
  // Every `gh api` call that reaches the graphql endpoint is denied, with the
  // endpoint written first or after a flag, and with a wrapper prefix or a
  // surrounding command. The endpoint is the first argument that is not a
  // flag, which is the position the rules name.
  for (const token of GRAPHQL_ENDPOINT_TOKENS) {
    denies[`gh api ${token}`] = 'deny';
    denies[`gh api ${token} *`] = 'deny';
    denies[`*gh api ${token}*`] = 'deny';
    denies[`*gh api -* ${token}*`] = 'deny';
  }
  return denies;
}
