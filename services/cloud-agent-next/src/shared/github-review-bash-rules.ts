const SUMMARY_COMMENT_ENDPOINTS = ['repos/*/issues/*/comments', 'repos/*/issues/comments/*'];
// The leading repository segments are not needed once a rule already requires
// `gh api` and a flag; keeping only the issue/comment suffix preserves the
// slash boundaries while shortening every generated key.
const SUMMARY_COMMENT_TOKEN_ENDPOINTS = ['/issues/*/comments', '/issues/comments/*'];

export const GH_API_SHORT_WRITE_FLAGS = ['X', 'f', 'F'] as const;
export const GH_API_SHORT_BUNDLE_PREFIXES = ['i', 's', 'v'] as const;

export const GH_API_GLOBAL_FLAG_TOKENS = [
  ...GH_API_SHORT_WRITE_FLAGS.map(flag => `-${flag}*`),
  ...GH_API_SHORT_BUNDLE_PREFIXES.flatMap(prefix => [
    `-${prefix}'*`,
    `-${prefix}"*`,
    `-${prefix}/*`,
    `-${prefix}{*`,
    ...GH_API_SHORT_WRITE_FLAGS.map(flag => `-${prefix}${flag}*`),
  ]),
  ...GH_API_SHORT_BUNDLE_PREFIXES.flatMap(first =>
    GH_API_SHORT_BUNDLE_PREFIXES.map(second => `-${first}${second}*`)
  ),
  '-{*',
  '{,-*',
  '{-*',
  '--{*',
  '--m*',
  '--f*',
  '--r*',
  '--ho*',
  "--h'*",
  '--h"*',
  '--h/*',
  '--h{*',
  "'-*",
  '"-*',
  '/-*',
  "''-*",
  "''/*",
  "''\"*",
  "'''*",
  '""-*',
  '""/*',
  '""\'*',
  '"""*',
  "-'*",
  '-"*',
  '-/*',
  "--'*",
  '--"*',
  '--/*',
] as const;

export const GH_API_INPUT_FLAG_TOKENS = [
  '--inp*',
  "--i'*",
  '--i"*',
  '--i/*',
  '--i{*',
  "--in'*",
  '--in"*',
  '--in/*',
  '--in{*',
] as const;

const SUMMARY_WRITE_FLAG_TOKENS = [
  ...new Set([...GH_API_GLOBAL_FLAG_TOKENS, ...GH_API_INPUT_FLAG_TOKENS]),
];

// A shell treats any run of spaces and tabs as one separator, so matching the
// final separator character before the flag covers every mixed space/tab run.
const FLAG_SEPARATORS = [' ', '\t'] as const;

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
  for (const endpoint of SUMMARY_COMMENT_TOKEN_ENDPOINTS) {
    for (const flag of SUMMARY_WRITE_FLAG_TOKENS) {
      for (const separator of FLAG_SEPARATORS) {
        // Matched anywhere in the command text (a leading wildcard allows a
        // wrapper prefix or a surrounding command), so a write form cannot
        // move out of reach. The flag keeps its argument boundary: it is
        // written after a separator run, in either argument order. Both
        // orders are needed because a flag can precede or follow the endpoint.
        // Every flag token already ends in `*`, which absorbs any trailing
        // argument text.
        denies[`*gh api*${separator}${flag}${endpoint}*`] = 'deny';
        denies[`*gh api*${endpoint}*${separator}${flag}`] = 'deny';
      }
    }
  }
  for (const endpoint of SUMMARY_COMMENT_ENDPOINTS) {
    // A shell line continuation reads as `/` before a newline after the
    // matcher normalizes backslashes, and any `$` or backtick expansion can
    // hide a flag at its boundary.
    denies[`*gh api*/\n*${endpoint}*`] = 'deny';
    denies[`*gh api*${endpoint}*/\n*`] = 'deny';
    for (const separator of FLAG_SEPARATORS) {
      denies[`*gh api*${separator}$*${endpoint}*`] = 'deny';
      denies[`*gh api*${endpoint}*${separator}$*`] = 'deny';
      denies[`*gh api*${separator}\`*${endpoint}*`] = 'deny';
      denies[`*gh api*${endpoint}*${separator}\`*`] = 'deny';
    }
    // Keep the earlier endpoint-first `--input` rule key available to callers
    // that inspect the generated permission map for it.
    denies[`gh api ${endpoint}* --input*`] = 'deny';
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
