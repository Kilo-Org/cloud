import { relative } from 'node:path';

import {
  bitbucketReviewInputPath,
  bitbucketReviewScratchDirectory,
} from '../shared/bitbucket-review-target.js';
import {
  GH_API_GLOBAL_FLAG_TOKENS,
  GH_API_INPUT_FLAG_TOKENS,
} from '../shared/github-review-bash-rules.js';
import { matchesKiloPermissionPattern } from '../shared/profile-permission-policy.js';
import {
  isCodeReviewReplayOrigin,
  isUnattendedReadOnlyReviewOrigin,
} from '../shared/review-origin.js';

const DEFAULT_DENIED_COMMAND_PATTERNS = ['rm -rf', 'sudo rm', 'mkfs', 'dd if='];

export { bitbucketReviewInputPath, bitbucketReviewScratchDirectory };

// Keep in sync with: cloudflare-code-review-infra/src/code-review-orchestrator.ts
// mkdir and touch are intentionally allowed for agent scratch space during analysis
const CODE_REVIEW_ALLOWED_COMMANDS = [
  'ls',
  'cat',
  'echo',
  'pwd',
  'find',
  'grep',
  'rg',
  'wc',
  'sort',
  'uniq',
  'cut',
  'tr',
  'nl',
  'jq',
  'gh pr diff',
  'gh pr view',
  'gh api repos/*/pulls/*/reviews',
  'gh api repos/*/pulls/*/comments',
  'gh api repos/*/issues/*/comments',
  'gh api repos/*/issues/*/comments --input*',
  'gh api repos/*/issues/comments/* -X PATCH*',
  'gh api repos/*/pulls/*/reviews --input*',
  'glab mr diff',
  'glab mr view',
  'glab api --method POST *merge_requests/*/notes*',
  'glab api --method PUT *merge_requests/*/notes/*',
  'glab api --method POST *merge_requests/*/discussions*',
  'whoami',
  'date',
  'stat',
  'file',
  'head',
  'tail',
  'cd',
  'mkdir',
  'touch',
];

export type GitHubPullRequestReadTarget = {
  repo: string;
  number: number;
};

// The pull read carries no argument. A rule is anchored at both ends of the
// whole command text and has no argument boundary, so a rule with a trailing
// wildcard would also admit a write flag, including a short-option bundle that
// `gh` parses apart. The rule is therefore one exact command for the session's
// own pull request, and any added argument matches no rule.
const GITHUB_REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function githubPullRequestReadCommand(target: GitHubPullRequestReadTarget): string | undefined {
  if (!GITHUB_REPOSITORY_NAME.test(target.repo)) return undefined;
  if (!Number.isSafeInteger(target.number) || target.number <= 0) return undefined;
  return `gh api repos/${target.repo}/pulls/${target.number}`;
}

const BITBUCKET_CODE_REVIEW_SHELL_SYNTAX_DENIES = [
  '*$*',
  '*`*',
  '*;*',
  '*|*',
  '*&&*',
  '*||*',
  '*>*',
  '*\n*',
];

function bitbucketCodeReviewAllowedCommands(reviewId: string): string[] {
  const inputPath = bitbucketReviewInputPath(reviewId);
  return [
    'bb',
    'bb help',
    'bb --help',
    'bb -h',
    'bb pr current',
    'bb pr create --title *',
    'bb pr view *',
    'bb pr diff *',
    'bb comments list *',
    'bb comments create * --input -',
    'bb comments create-batch * --input -',
    'bb comments update * * --input -',
    `bb comments create * --input - < ${inputPath}`,
    `bb comments create-batch * --input - < ${inputPath}`,
    `bb comments update * * --input - < ${inputPath}`,
  ];
}

function bitbucketCodeReviewDeniedCommands(reviewId: string): string[] {
  const inputPath = bitbucketReviewInputPath(reviewId);
  return [
    'bb pr create --title * < *',
    'bb pr view * ?*',
    'bb pr diff * ?*',
    'bb comments list * ?*',
    'bb comments create * * --input -',
    'bb comments create-batch * * --input -',
    'bb comments update * * * --input -',
    `bb comments create * * --input - < ${inputPath}`,
    `bb comments create-batch * * --input - < ${inputPath}`,
    `bb comments update * * * --input - < ${inputPath}`,
  ];
}

const BITBUCKET_CODE_REVIEW_DIFF_NAME_ONLY_ALLOWED_COMMANDS = ['bb pr diff * --name-only'];

const BITBUCKET_CODE_REVIEW_DIFF_NAME_ONLY_DENIED_COMMANDS = [
  'bb pr diff * ?* --name-only',
  'bb pr diff * --name-only ?*',
];

// Generates every proper prefix of each option (starting at length 2 for `-x...`
// and length 3 for `--x...`, up to `option.length - 1`) paired with `'`, `"`,
// `/`, `$`, and `{`, so no split position inside a denied option can be missed.
function optionSplitPrefixes(options: readonly string[]): string[] {
  const prefixes = new Set<string>();
  for (const option of options) {
    const start = option.startsWith('--') ? 3 : 2;
    for (let length = start; length < option.length; length += 1) {
      prefixes.add(option.slice(0, length));
    }
  }
  return [...prefixes].flatMap(prefix => [
    `${prefix}'*`,
    `${prefix}"*`,
    `${prefix}/*`,
    `${prefix}$*`,
    `${prefix}{*`,
  ]);
}

// Blocks shell brace expansion (`{a..b}` anywhere, plus comma-list brace
// prefixes attached to flags or empty quotes) without matching quoted regex
// quantifiers or code literals like `rg -n 'a{1,3}' src` or
// `rg -n 'import { a, b }' src`.
function braceExpansionFlagDenies(commandHead: string): string[] {
  return [
    `${commandHead}*{*..*}*`,
    ...[' ', '\t'].flatMap(sep => [
      `${commandHead}*${sep}-{*,*}*`,
      `${commandHead}*${sep}-?{*,*}*`,
      `${commandHead}*${sep}--{*,*}*`,
      `${commandHead}*${sep}--?{*,*}*`,
      `${commandHead}*${sep}--??{*,*}*`,
      `${commandHead}*${sep}{*-*,*}*`,
      `${commandHead}*${sep}{*,*-*}*`,
      `${commandHead}*${sep}{*$*,*}*`,
      `${commandHead}*${sep}{*,*$*}*`,
      `${commandHead}*${sep}{*,*}-*`,
      `${commandHead}*${sep}{*,*}'-*`,
      `${commandHead}*${sep}{*,*}"-*`,
      `${commandHead}*${sep}{*,*}/-*`,
      `${commandHead}*${sep}{*,*}''*`,
      `${commandHead}*${sep}{*,*}""*`,
      `${commandHead}*${sep}{*,*}"$*`,
      `${commandHead}*${sep}{*,*}$*`,
    ]),
    `${commandHead}*''{*,*}*`,
    `${commandHead}*""{*,*}*`,
  ];
}

// Blocks embedded shell expansions (`$(...)`, `${...}`, `$IFS`, backticks) and
// ANSI-C quoting (`$'...'`) after `-`, `=`, quotes, escapes, or immediately
// followed by an escaped character (`/` after normalization), without rejecting
// a trailing single-quoted regex anchor like `'foo$' src/app.ts`.
function embeddedExpansionDenies(commandHead: string): string[] {
  return [
    `${commandHead}*$(*`,
    `${commandHead}*\${*`,
    `${commandHead}*-$'*`,
    `${commandHead}*=$'*`,
    `${commandHead}*''$'*`,
    `${commandHead}*""$'*`,
    `${commandHead}*$'/*`,
    `${commandHead}* $'*`,
    `${commandHead}*\t$'*`,
    `${commandHead}*$IFS*`,
    `${commandHead}*\`*`,
    ...braceExpansionFlagDenies(commandHead),
  ];
}

// Shared whitespace-delimited obfuscated option prefixes (backslash-escaped,
// quote-split, doubled-quote, and bare `$`-expanded tokens) denied on utilities
// with dangerous options (`sort`, `find`, and `git` read subcommands).
const OBFUSCATED_FLAG_PREFIXES = [
  '/-*',
  '-/*',
  '--/*',
  "-'*",
  '-"*',
  "--'*",
  '--"*',
  "'-'*",
  '\'-"*',
  "'-/*",
  '"-\'*',
  '"-"*',
  '"-/*',
  "'--*",
  '"--*',
  "''-*",
  '""-*',
  "''\"*",
  '""\'*',
  "''/*",
  '""/*',
  "''$*",
  '""$*',
  "'''*",
  '"""*',
  '"$*',
  '"-*$*',
  '/-*$*',
  '-$*',
  '--$*',
] as const;

// Shared split and obfuscated option denials for git read subcommands, covering
// backslash-escaped, quote-split, and shell-expanded spellings of each option.
function gitObfuscatedFlagDeniedPatterns(options: readonly string[]): string[] {
  return [
    ...embeddedExpansionDenies('git'),
    ...[' ', '\t'].flatMap(sep => [
      ...OBFUSCATED_FLAG_PREFIXES.map(prefix => `git*${sep}${prefix}`),
      ...optionSplitPrefixes(options).map(prefix => `git*${sep}${prefix}`),
    ]),
  ];
}

// `rg --pre` executes an arbitrary preprocessor command for every searched file.
// Ripgrep requires the exact `--pre` / `--pre-glob` spelling (no prefix
// abbreviation), so `--pretty`, `--prefix`, regex `$` anchors (`rg --pcre2
// 'foo$' src`), and quoted search patterns (`rg -e '-n --pretty' src`,
// `rg "---" docs`, `rg "-1" src`, `rg -F "--method" src`, `rg '\d+' src`) stay
// allowed while every plain, `=`, tab, quote-split, backslash-split (normalized
// to `/`), `$`/backtick-expanded, and line-continued form of `--pre` is refused.
const RG_PRE_FLAG_TOKENS = [
  '--pre',
  '--pre\t*',
  '--pre=*',
  '--pre-glob*',
  "'--pre'*",
  "'--pre=*",
  "'--pre-glob*",
  "'--'p*",
  "'--'\"*",
  "'--'/*",
  "'--'$*",
  "'--'_*",
  "'--''*",
  "'--'{*",
  '\'--"*',
  "'--/*",
  "'--p'*",
  '\'--p"*',
  "'--p/*",
  "'--p$*",
  "'--pr'*",
  '\'--pr"*',
  "'--pr/*",
  "'--pr$*",
  '"--pre"*',
  '"--pre=*',
  '"--pre-glob*',
  '"--""*',
  '"--"\'*',
  '"--"/*',
  '"--"$*',
  '"--"p*',
  '"--"_*',
  '"--"{*',
  '"--\'*',
  '"--/*',
  '"--$*',
  '"--p\'*',
  '"--p"*',
  '"--p/*',
  '"--p$*',
  '"--pr\'*',
  '"--pr"*',
  '"--pr/*',
  '"--pr$*',
  '"--pre$*',
  '/--pre',
  '/--pre\t*',
  '/--pre=*',
  '/--pre-glob*',
  "/--'*",
  '/--"*',
  '/--/*',
  '/--$*',
  '/--{*',
  '/--p*',
  "'-'-*",
  "'-'\"*",
  "'-'/*",
  "'-'$*",
  "'-'p*",
  "'-''*",
  "'-'{*",
  '\'-"*',
  "'-/*",
  '"-""*',
  '"-"-*',
  '"-"\'*',
  '"-"/*',
  '"-"$*',
  '"-"p*',
  '"-"{*',
  '"-\'*',
  '"-/*',
  '"-$*',
  '/-/-*',
  "/-'*",
  '/-"*',
  '/-/*',
  '/-$*',
  '/-{*',
  "-'*",
  '-"*',
  '-/*',
  '-$*',
  "--'*",
  '--"*',
  '--/*',
  '--$*',
  ...optionSplitPrefixes(['--pre']),
  "--pre'*",
  '--pre"*',
  '--pre/*',
  '--pre$*',
  '--pre{*',
  "''\"*",
  '""\'*',
  "'''*",
  '"""*',
  "''-*",
  '""-*',
  "''/*",
  '""/*',
  "''$*",
  '""$*',
  '"$*',
  '$*',
];

const RG_PRE_DENIED_PATTERNS = [
  ...RG_PRE_FLAG_TOKENS.flatMap(token => [`rg* ${token}`, `rg*\t${token}`]),
  ...embeddedExpansionDenies('rg'),
  'rg*/\n*',
];

const CODE_REVIEW_GH_API_LEGACY_DENIED_PATTERNS = [
  ...[
    'gh api repos/*/pulls/*/reviews',
    'gh api repos/*/pulls/*/comments',
    'gh api repos/*/issues/*/comments',
  ].flatMap(endpoint =>
    ['--method', '-X', '-f', '-F', '--field', '--raw-field'].map(flag => `${endpoint} ${flag}*`)
  ),
  'gh api repos/*/pulls/*/comments --input*',
];

// Installed in `denied` BEFORE the exact `CODE_REVIEW_HEREDOC_PUBLICATION_ALLOWED_COMMANDS`
// re-allows, so mutating flags anywhere on `gh api *` (including before the
// endpoint path suffix, or across multi-quote / multi-backslash / tab / bundle
// spellings) are refused without causing false positives on review heredoc
// bodies mentioning prose like `rm -f`, `--force`, or `--mode`. The flag tokens
// live with the review publisher rules so both maps share one definition.

const CODE_REVIEW_GH_API_WRITE_FLAG_DENIED_PATTERNS = [
  ...CODE_REVIEW_GH_API_LEGACY_DENIED_PATTERNS,
  ...GH_API_GLOBAL_FLAG_TOKENS.flatMap(token => [`gh api * ${token}`, `gh api *\t${token}`]),
  // Shell expansions (`$'-X'`, `${a}-X`, `$(...)`, backticks) never appear in
  // legitimate `gh api` read commands; heredoc publications are re-allowed
  // afterward so review bodies containing `$` or backticks keep working.
  'gh api *$*',
  'gh api *`*',
  'gh api *<(*',
  'gh api *>(*',
  'glab api *$*',
  'glab api *`*',
  'glab api *<(*',
  'glab api *>(*',
  ...braceExpansionFlagDenies('gh api'),
  // `pulls/*/comments` never accepts `--input`.
  ...GH_API_INPUT_FLAG_TOKENS.flatMap(token => [
    `gh api repos/*/pulls/*/comments* ${token}`,
    `gh api repos/*/pulls/*/comments*\t${token}`,
  ]),
  // Prevent spaces or tabs inside the repository/PR/comment path segments of a
  // non-heredoc `gh api` command without matching `/` inside `--jq` or `-H`.
  'gh api repos/* */pulls/*/reviews*',
  'gh api repos/*\t*/pulls/*/reviews*',
  'gh api repos/*/pulls/* */reviews*',
  'gh api repos/*/pulls/*\t*/reviews*',
  'gh api repos/* */pulls/*/comments*',
  'gh api repos/*\t*/pulls/*/comments*',
  'gh api repos/*/pulls/* */comments*',
  'gh api repos/*/pulls/*\t*/comments*',
  'gh api repos/* */issues/*/comments*',
  'gh api repos/*\t*/issues/*/comments*',
  'gh api repos/*/issues/* */comments*',
  'gh api repos/*/issues/*\t*/comments*',
  'gh api repos/* */issues/comments/*',
  'gh api repos/*\t*/issues/comments/*',
  'gh api */\n*',
];

// Installed AFTER `allowedAfterDenied` so even a heredoc publication command
// cannot smuggle flags or another endpoint before `/pulls/*/reviews`,
// `/issues/*/comments`, or `/issues/comments/* -X PATCH`, while ordinary
// heredoc body references like `/pulls/42` stay allowed.
const CODE_REVIEW_GH_API_HEREDOC_PATH_INJECTION_DENIED_PATTERNS = [
  'gh api repos/* */pulls/*/reviews --input -*<<*',
  'gh api repos/*\t*/pulls/*/reviews --input -*<<*',
  'gh api repos/*/pulls/* */reviews --input -*<<*',
  'gh api repos/*/pulls/*\t*/reviews --input -*<<*',
  'gh api repos/* */issues/*/comments --input -*<<*',
  'gh api repos/*\t*/issues/*/comments --input -*<<*',
  'gh api repos/*/issues/* */comments --input -*<<*',
  'gh api repos/*/issues/*\t*/comments --input -*<<*',
  'gh api repos/* */issues/comments/* -X PATCH*',
  'gh api repos/*\t*/issues/comments/* -X PATCH*',
  'gh api repos/*/issues/comments/* * -X PATCH*',
  'gh api repos/*/issues/comments/*\t* -X PATCH*',
];

// Boolean short options of `sort` that can precede `-o<file>` in a single
// short-option bundle (e.g. `sort -ro.git/config`, `sort -nro/tmp/pwn`).
// Long `--*` flags start with `--` (not `-<letter>`) so safe options like
// `--random-sort` and `--version-sort` stay allowed.
const CODE_REVIEW_SORT_SHORT_BUNDLE_PREFIXES = [
  'b',
  'd',
  'f',
  'g',
  'h',
  'i',
  'M',
  'n',
  'R',
  'r',
  'u',
  'V',
  'z',
  'c',
  'C',
  'm',
  's',
] as const;

const CODE_REVIEW_DENIED_COMMAND_PATTERNS = [
  ...RG_PRE_DENIED_PATTERNS,
  'bash',
  'sh',
  'zsh',
  'fish',
  // A rule is evaluated against the whole command text, and the matcher has no
  // character class, so a rule cannot test one argument token. The entries
  // below therefore refuse the find and sort options that start another program
  // or write a file by name. A command that matches no rule resolves to a
  // prompt, and a code-review session rejects every prompt, so a utility whose
  // only permitted forms cannot be written as a rule keeps no allow rule.
  // `sort` writes the file named by its output option, so that option is refused
  // at each position it can take, with either separator. The option may take
  // its file attached or separated, as `-oconfig`, `-o file`, and `-o\tconfig`.
  // A rule ending in `*` already matches every attached and separated spelling.
  'sort -o*',
  'sort * -o*',
  'sort -*o',
  'sort * -*o',
  'sort*\t-o*',
  // The only long option of `sort` that starts with `o` is `--output`, so the
  // abbreviation has exactly one meaning and a prefix is refused here.
  'sort* --o*',
  'sort*\t--o*',
  'find *-exec*',
  'find *-ok*',
  'find *-delete*',
  'find *-fprint*',
  'find *-fls*',
  ...CODE_REVIEW_SORT_SHORT_BUNDLE_PREFIXES.map(flag => `sort*${flag}$'*`),
  'sort *--compress-program*',
  'sort *--co*',
  // A `--co`-prefixed option (`--compress-program` and its abbreviations) is
  // refused after either separator, including a separator run after `sort`.
  'sort* --co*',
  'sort*\t--co*',
  ...[' ', '\t'].flatMap(sep => [
    ...OBFUSCATED_FLAG_PREFIXES.map(prefix => `sort*${sep}${prefix}`),
    ...CODE_REVIEW_SORT_SHORT_BUNDLE_PREFIXES.flatMap(flag => [
      `sort*${sep}-${flag}o*`,
      `sort*${sep}-${flag}$*`,
      `sort*${sep}-${flag}'*`,
      `sort*${sep}-${flag}"*`,
      `sort*${sep}-${flag}/*`,
      `sort*${sep}-${flag}{*`,
      ...CODE_REVIEW_SORT_SHORT_BUNDLE_PREFIXES.map(second => `sort*${sep}-${flag}${second}*`),
    ]),
    `sort*${sep}'-o*`,
    `sort*${sep}"-o*`,
    `sort*${sep}-o'*`,
    `sort*${sep}-o"*`,
    `sort*${sep}-o/*`,
    `sort*${sep}-o$*`,
    `sort*${sep}-*''*`,
    `sort*${sep}-*""*`,
    `sort*${sep}$*`,
    ...["'", '"', '/', '$', '{'].map(suffix => `sort*${sep}--c${suffix}*`),
    ...OBFUSCATED_FLAG_PREFIXES.map(prefix => `find*${sep}${prefix}`),
    ...["'-e*", '"-e*', "'-o*", '"-o*', "'-d*", '"-d*', "'-f*", '"-f*'].map(
      prefix => `find*${sep}${prefix}`
    ),
    `find*${sep}-*''*`,
    `find*${sep}-*""*`,
    `find*${sep}$*`,
    ...optionSplitPrefixes([
      '-exec',
      '-execdir',
      '-ok',
      '-okdir',
      '-delete',
      '-fprint',
      '-fprint0',
      '-fprintf',
      '-fls',
    ]).map(prefix => `find*${sep}${prefix}`),
  ]),
  ...embeddedExpansionDenies('find'),
  ...embeddedExpansionDenies('sort'),
  'find*/\n*',
  'sort*/\n*',
  'uniq * *',
  'uniq *\t*',
  'uniq*\t* *',
  'uniq*\t*\t*',
  'python',
  'python3',
  'node',
  'irb',
  'php -a',
  'rails console',
  'vi',
  'vim',
  'nvim',
  'nano',
  'emacs',
  'less',
  'more',
  'top',
  'htop',
  'watch',
  'tail -f',
  'ssh',
  'tmux',
  'screen',
  'gh pr merge',
  'gh pr review',
  'gh pr create',
  'gh pr close',
  'gh pr edit',
  'gh pr checkout',
  'gh auth login',
  'gh auth refresh',
  'gh issue',
  'gh repo create',
  'gh repo fork',
  'glab auth',
  'glab mr approve',
  'glab mr close',
  'glab mr create',
  'glab mr delete',
  'glab mr merge',
  'glab mr reopen',
  'glab mr update',
  'glab repo',
  'glab issue',
  'glab pipeline',
  'glab release',
  'glab variable',
  'npm test',
  'pnpm test',
  'bun test',
  'yarn test',
  'pytest',
  'vitest',
];

// A permission rule is anchored at both ends of the whole command text, so a
// read rule names the subcommand directly after git. Every other git form keeps
// the git denial, including a read that carries a global option.
const CODE_REVIEW_GIT_READ_SUBCOMMANDS = [
  'diff',
  'fetch',
  'log',
  'pull',
  'rev-parse',
  'show',
  'status',
];

// The review workflow reads with these subcommands and the options named here
// are outside that workflow, so each read rule keeps a matching denial pattern.
// Git accepts any unambiguous prefix of a long option, and the matcher has no
// character class, so a pattern covers the shortest accepted prefix at any
// position, with `=` and with a separating space. `--upload-pack` is the only
// fetch or pull option that starts with `--upl`, so the shorter prefix keeps
// `--unshallow` and the update options available to a shallow review clone. The
// `ext::` remote helper runs the command carried in its URL locally, and that
// URL carries no option, so each read subcommand that takes a remote denies it.
const CODE_REVIEW_GIT_READ_DENIED_OPTION_PATTERNS = [
  // Every read subcommand shares the shell-expansion, brace-expansion,
  // obfuscated-flag, and split-option denials. The `git` head already denies
  // any command outside these read subcommands, so naming the shared forms
  // once covers each read subcommand without duplicating them per subcommand.
  ...gitObfuscatedFlagDeniedPatterns(['--ext-diff', '--output', '--text', '--upload-pack']),
  ...['fetch', 'pull'].flatMap(subcommand => [
    `git ${subcommand} *--upl*`,
    `git ${subcommand} *ext::*`,
    `git ${subcommand} *::*`,
    `git ${subcommand} *:/:*`,
    `git ${subcommand} *:*'*:*`,
    `git ${subcommand} *:*"*:*`,
    `git ${subcommand} *ext:*/*:*`,
    `git ${subcommand} *:{*,*}*`,
    `git ${subcommand} *{*,*}:*`,
    `git ${subcommand} *{*:*,*}*`,
    `git ${subcommand} *{*,*:*}*`,
    `git ${subcommand} *$*`,
  ]),
  ...['diff', 'log', 'show'].flatMap(subcommand => [
    `git ${subcommand} *--output*`,
    `git ${subcommand} *--ext-diff*`,
    `git ${subcommand} *--text*`,
    ...[' ', '\t'].flatMap(sep => [`git ${subcommand}*${sep}$*`]),
  ]),
  ...CODE_REVIEW_GIT_READ_SUBCOMMANDS.map(subcommand => `git ${subcommand}*/\n*`),
];

// Kilo v2 includes a heredoc body in the classified command text, and the forge
// publication commands send their JSON payload as a heredoc whose body often
// carries `>`. Output redirects are denied on every allowed command first, and
// only the exact `--input - << 'EOF'\n` (and `<<-` / `"EOF"` / `EOF`) heredoc
// publication forms with an immediate newline after the delimiter are
// re-allowed afterward. Requiring `\n` immediately after the delimiter rejects
// any redirect (any FD, operator, or custom delimiter) placed after `<<` on the
// command line, while the `*>*--input -*<<*` denial below rejects any redirect
// placed before `--input - <<` (including body-spoofed headers). Remove this
// heredoc exemption once the CLI hides heredoc bodies from the matched text.
//
// Known remaining gaps: a `?` in the endpoint and endpoint pinning for the glab
// forms.
const CODE_REVIEW_GLAB_HEADER_SUFFIXES = [
  ' -H "Content-Type: application/json"',
  ' /\n  -H "Content-Type: application/json"',
];

const CODE_REVIEW_HEREDOC_PUBLICATION_PREFIXES = [
  'gh api repos/*/pulls/*/reviews',
  'gh api repos/*/issues/*/comments',
  'gh api repos/*/issues/comments/* -X PATCH',
  'glab api --method POST projects/*/merge_requests/*/notes',
  'glab api --method POST "projects/*/merge_requests/*/notes"',
  ...CODE_REVIEW_GLAB_HEADER_SUFFIXES.map(
    suffix => `glab api --method POST "projects/*/merge_requests/*/notes"${suffix}`
  ),
  'glab api --method PUT projects/*/merge_requests/*/notes/*',
  ...CODE_REVIEW_GLAB_HEADER_SUFFIXES.map(
    suffix => `glab api --method PUT "projects/*/merge_requests/*/notes/*"${suffix}`
  ),
  'glab api --method POST projects/*/merge_requests/*/discussions',
  'glab api --method POST "projects/*/merge_requests/*/discussions"',
  ...CODE_REVIEW_GLAB_HEADER_SUFFIXES.map(
    suffix => `glab api --method POST "projects/*/merge_requests/*/discussions"${suffix}`
  ),
];

const CODE_REVIEW_HEREDOC_PUBLICATION_ALLOWED_COMMANDS = [
  // Exact non-heredoc PATCH publication form (re-allowed after `gh api * -X*`).
  'gh api repos/*/issues/comments/* -X PATCH --input -',
  ...CODE_REVIEW_HEREDOC_PUBLICATION_PREFIXES.flatMap(prefix =>
    ['<<', '<<-'].flatMap(operator =>
      [' ', ''].flatMap(space =>
        ["'EOF'", '"EOF"'].map(
          delimiter => `${prefix} --input - ${operator}${space}${delimiter}\n*`
        )
      )
    )
  ),
];

// `--jq`, `-q`, `--template`, and `-t` let gh choose the bytes it writes. The
// review reads them without a redirect, so they are refused together with a `>`
// across spaces, tabs, quotes, and backslash escapes.
const CODE_REVIEW_PUBLICATION_SHAPED_REDIRECT_DENIED_PATTERNS = [
  '--jq',
  '--template',
  '-q',
  '-t',
].flatMap(option =>
  [' ', '\t'].flatMap(sep => [
    `gh api *${sep}${option}*>*`,
    `gh api *>*${sep}${option}*`,
    `gh api *${sep}'${option}*>*`,
    `gh api *${sep}"${option}*>*`,
    `gh api *${sep}/${option}*>*`,
    `gh api *>*${sep}'${option}*`,
    `gh api *>*${sep}"${option}*`,
    `gh api *>*${sep}/${option}*`,
  ])
);

// Reject any `>` appearing before `--input - ... <<`, closing redirects placed
// before `--input -` on `glab api` commands as well as attempts to spoof an
// allowed `--input - << 'EOF'\n` header inside a heredoc body after a command-
// line redirect.
const CODE_REVIEW_PUBLICATION_INLINE_REDIRECT_DENIED_PATTERNS = [
  '*>*--input -*<<*',
  'gh api *>* -X PATCH --input -',
  ...['$', '`', '<(', '>(', '<<'].flatMap(token => [
    `gh api *${token}*--input -*<<*`,
    `gh api *${token}* -X PATCH --input -`,
    `glab api *${token}*--input -*<<*`,
  ]),
  // Prevent wrapping `--input - << 'EOF'\n` inside a quoted multiline argument
  // before a real unquoted `<<EOF` heredoc or redirect.
  ...["'", '"', '\n'].flatMap(token => [
    `gh api *${token}*--input -*<<*`,
    `gh api *${token}* -X PATCH --input -`,
  ]),
  "glab api *'*--input -*<<*",
  'glab api */"*--input -*<<*',
  'glab api * projects/*"*--input -*<<*',
  'glab api *projects/*"*/merge_requests/*--input -*<<*',
  'glab api */merge_requests/*"*/notes*--input -*<<*',
  'glab api */merge_requests/*"*/discussions*--input -*<<*',
  'glab api */notes/*"*"* -H *--input -*<<*',
  'glab api */notes/*"*"* /\n*--input -*<<*',
  'glab api *"*"*"*"*"*--input -*<<*',
];

// The policy denies the edit tool, so a review session writes no file. An output
// redirect on an allow-listed command is the one write form a pattern can name,
// and it is refused for every command the policy allows (including no-space
// redirects attached to wildcard-ending `gh api` / `glab api` entries). Heredoc
// publication commands are re-allowed afterward only with an immediate newline
// after the `EOF` delimiter.
const CODE_REVIEW_WRITE_REDIRECT_DENIED_PATTERNS = [
  ...CODE_REVIEW_ALLOWED_COMMANDS.map(command => `${command} *>*`),
  'gh api *>*',
  'glab api *>*',
];

const CODE_REVIEW_GIT_READ_WRITE_REDIRECT_DENIED_PATTERNS = CODE_REVIEW_GIT_READ_SUBCOMMANDS.map(
  subcommand => `git ${subcommand} *>*`
);

const SECURITY_AGENT_ALLOWED_COMMANDS = [
  'ls',
  'pwd',
  'cd',
  'echo',
  'git status',
  'git log',
  'git diff',
  'git show',
  'git ls-files',
];

// Commands that open arbitrary file contents are left out of the allowlist,
// because the matcher cannot distinguish a literal glob character from
// arbitrary text, so a shell glob can expand an allowed argument to a hidden
// or `.env` file before the command runs. The remaining commands inspect
// repository metadata, list paths, or read files only through git objects.
// The matcher sees the command text before the shell expands globs or removes
// backslashes, and it normalizes every backslash to a slash, so path protection
// is stated over the normalized text. Deny every argument that starts with a
// dot or contains a hidden path component: this covers literal names, relative
// dot paths (`src/.env`), and escaped leading dots (`.\env.txt` normalizes to
// `./env.txt`), all of which can resolve to a hidden file. Also deny absolute,
// home-relative, and `=`-attached option paths, which keeps reads inside the
// repository and away from paths such as `/proc/self/environ`.
const SECURITY_AGENT_PATH_DENIED_PATTERNS = [
  '* .*',
  '*\t.*',
  '* ./*',
  '*\t./*',
  '*/.*',
  '*:.*',
  '* /*',
  '*\t/*',
  '* ~*',
  '*\t~*',
  '*=/*',
  '*=.*',
  '*=~*',
];

// The read tool refuses `.env` paths. Allowed shell commands name the same
// files directly, and the matcher normalizes a backslash to a slash, so deny
// the plain name and every split spelling anywhere in the command text,
// including suffixes a glob can expand to a secret file name.
const SECURITY_AGENT_ENV_FILE_DENIED_PATTERNS = (() => {
  const name = '.env';
  const spellings = new Set<string>([name]);
  for (let mask = 1; mask < 1 << (name.length - 1); mask += 1) {
    let spelling = '';
    for (let index = 0; index < name.length; index += 1) {
      spelling += name.charAt(index);
      if (index < name.length - 1 && (mask & (1 << index)) !== 0) spelling += '/';
    }
    spellings.add(spelling);
  }
  return [...spellings].map(spelling => `*${spelling}*`);
})();

const SECURITY_AGENT_DENIED_COMMAND_PATTERNS = [
  'git*--output*',
  'git*--ext-diff*',
  'git*--text*',
  'git*--no-index*',
  ...gitObfuscatedFlagDeniedPatterns(['--ext-diff', '--no-index', '--output', '--text']),
  ...SECURITY_AGENT_PATH_DENIED_PATTERNS,
  ...SECURITY_AGENT_ENV_FILE_DENIED_PATTERNS,
];

const SECURITY_AGENT_SHELL_SYNTAX_DENIES = [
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
];

/**
 * Code Review Eval replay runs inside a sealed snapshot with no forge or remote
 * access. This default-deny policy admits only local read-only inspection: no
 * network tools, no forge CLIs, no remote git transport and no file creation.
 * The existing dangerous-option and output-redirect denials stay in force.
 */
const CODE_REVIEW_REPLAY_ALLOWED_COMMANDS = [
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
];

const CODE_REVIEW_REPLAY_GIT_READ_SUBCOMMANDS = ['diff', 'log', 'show', 'status', 'rev-parse'];

// `/proc` carries the process environment, and shell expansion can build any
// path spelling before execution. Replay reads only workspace-relative paths:
// deny absolute paths for the read commands, every `/proc` path spelling, the
// shell-expanded forms that still contain the literal `self/environ` suffix,
// and backslash splits of `proc` (the matcher normalizes them to slashes).
function splitWordSlashPatterns(word: string): string[] {
  const patterns: string[] = [];
  for (let mask = 1; mask < 1 << (word.length - 1); mask += 1) {
    let spelling = word.slice(0, 1);
    for (let index = 1; index < word.length; index += 1) {
      if ((mask & (1 << (index - 1))) !== 0) spelling += '/';
      spelling += word.slice(index, index + 1);
    }
    patterns.push(`*${spelling}/*`);
  }
  return patterns;
}

const CODE_REVIEW_REPLAY_READ_COMMANDS = [
  'ls',
  'cat',
  'stat',
  'file',
  'head',
  'tail',
  'wc',
  'nl',
  'cut',
  'sort',
  'uniq',
];

const CODE_REVIEW_REPLAY_ABSOLUTE_PATH_DENIED_PATTERNS = CODE_REVIEW_REPLAY_READ_COMMANDS.flatMap(
  command => [`${command} /*`, `${command} * /*`]
);

const CODE_REVIEW_REPLAY_PATH_DENIED_PATTERNS = [
  ...CODE_REVIEW_REPLAY_ABSOLUTE_PATH_DENIED_PATTERNS,
  '*/proc/*',
  '* proc/*',
  '* "proc/*',
  "* 'proc/*",
  '* */environ *',
  '* */environ?',
  ...splitWordSlashPatterns('proc'),
];

// `uniq` writes its second positional operand. A pattern cannot count operands
// after a free-form option list, so enumerate the read-only flag tokens and
// allow one operand for each while a matching deny requires two operands.
function uniqFlagBases(): { single: string[]; multi: string[] } {
  const short = ['c', 'd', 'u', 'i'];
  const single = new Set<string>();
  const walk = (prefix: string, remaining: string[]) => {
    if (prefix.length > 0) single.add(`uniq -${prefix}`);
    for (const [index, letter] of remaining.entries()) {
      walk(
        prefix + letter,
        remaining.filter((_, candidate) => candidate !== index)
      );
    }
  };
  walk('', short);
  for (const flag of ['--count', '--repeated', '--unique', '--ignore-case']) {
    single.add(`uniq ${flag}`);
  }
  const multi: string[] = [];
  for (const first of short) {
    for (const second of short) {
      if (first !== second) multi.push(`uniq -${first} -${second}`);
    }
  }
  return { single: [...single], multi };
}

const CODE_REVIEW_REPLAY_UNIQ_BASES = uniqFlagBases();
const CODE_REVIEW_REPLAY_UNIQ_SINGLE_FILE_ALLOWED_PATTERNS =
  CODE_REVIEW_REPLAY_UNIQ_BASES.single.map(base => `${base} *`);
const CODE_REVIEW_REPLAY_UNIQ_TWO_OPERAND_DENIED_PATTERNS =
  CODE_REVIEW_REPLAY_UNIQ_BASES.single.map(base => `${base} * *?`);
const CODE_REVIEW_REPLAY_UNIQ_MULTI_SINGLE_FILE_ALLOWED_PATTERNS =
  CODE_REVIEW_REPLAY_UNIQ_BASES.multi.map(base => `${base} *`);
const CODE_REVIEW_REPLAY_UNIQ_MULTI_TWO_OPERAND_DENIED_PATTERNS =
  CODE_REVIEW_REPLAY_UNIQ_BASES.multi.map(base => `${base} * *?`);

const CODE_REVIEW_REPLAY_DENIED_COMMAND_PATTERNS = [
  // `find`, `sort`, `uniq` and the git reads keep the live review option denials.
  'sort -o *',
  'sort * -o *',
  'sort -o\t*',
  'sort * -o\t*',
  'sort -o?*',
  'sort * -o?*',
  'sort --output*',
  'sort * --output*',
  'sort --o*',
  'sort * --o*',
  'find *-exec*',
  'find *-ok*',
  'find *-delete*',
  'find *-fprint*',
  'find *-fls*',
  'sort -o',
  'sort -o*',
  'sort -*o',
  'sort --output',
  'sort --output*',
  'sort * -o',
  'sort * -o*',
  'sort * -*o',
  'sort * --output',
  'sort * --output*',
  'sort *--compress-program*',
  'sort *--co*',
  // A trailing ` *` is compiled as an optional group that matches one operand,
  // so the `?` on the last wildcard keeps `uniq README.md` allowed while
  // refusing the two-operand form that writes its second path.
  'uniq * *?',
  'rg *--pre*',
  'rg *--pre-glob*',
  ...CODE_REVIEW_REPLAY_PATH_DENIED_PATTERNS,
  'gh',
  'glab',
  'bb',
  'git fetch',
  'git pull',
  'git remote',
  'git ls-remote',
  'git clone',
  'git submodule',
  'git credential',
  'git config',
  'mkdir',
  'touch',
  'curl',
  'wget',
];

const CODE_REVIEW_REPLAY_GIT_READ_DENIED_OPTION_PATTERNS = [
  'git diff *--output*',
  'git log *--output*',
  'git show *--output*',
  'git diff *--ext-diff*',
  'git log *--ext-diff*',
  'git show *--ext-diff*',
  'git diff *--text*',
  'git log *--text*',
  'git show *--text*',
  'git log *--all*',
  ...CODE_REVIEW_REPLAY_PATH_DENIED_PATTERNS,
];

const CODE_REVIEW_REPLAY_WRITE_REDIRECT_DENIED_PATTERNS = [
  ...CODE_REVIEW_REPLAY_ALLOWED_COMMANDS,
  ...CODE_REVIEW_REPLAY_GIT_READ_SUBCOMMANDS.map(subcommand => `git ${subcommand}`),
].map(command => `${command} *>*`);

// A redirect into the repository's git directory can write configuration that
// makes an allowed git read run a program.
const CODE_REVIEW_REPLAY_GIT_DIR_REDIRECT_DENIED_PATTERNS = [
  '*>.git/*',
  '*> .git/*',
  '*>./.git/*',
  '*> ./.git/*',
];

const SECURITY_REMEDIATION_ALLOWED_COMMANDS = [
  'ls',
  'cat',
  'echo',
  'pwd',
  'find',
  'grep',
  'rg',
  'wc',
  'sort',
  'uniq',
  'cut',
  'tr',
  'nl',
  'jq',
  'git',
  'git status',
  'git diff',
  'git branch',
  'git checkout',
  'git switch',
  'git add',
  'git commit',
  'git push',
  'gh pr create',
  'gh pr view',
  'gh pr diff',
  'npm',
  'npm install',
  'npm run',
  'npm test',
  'pnpm',
  'pnpm install',
  'pnpm run',
  'pnpm test',
  'bun',
  'bun install',
  'bun run',
  'bun test',
  'yarn',
  'yarn install',
  'yarn run',
  'yarn test',
  'python',
  'python3',
  'python -m',
  'python3 -m',
  'pip',
  'pip3',
  'pytest',
  'go',
  'go test',
  'mvn',
  'gradle',
  'bundle',
  'vitest',
  'sed',
  'cd',
  'mkdir',
  'touch',
  'cp',
  'mv',
  'rm',
];

// This policy admits the plain push and requires every other push form to
// resolve to deny. A push rewrites remote history only when it carries an
// option or a `+` refspec, or when git reads a force from its own
// configuration. A rule is anchored at both ends of the whole command text,
// with neither a character class nor a way to see one argument token, so the
// requirement is stated as one rule per position.
//
// A shell hands git the command after its own word splitting, so any run of
// spaces or tabs is one separator. A rule cannot bound a run, so the head takes
// a `*` in place of the separator run; the matcher's `.` matches a tab under its
// single-line flag, so that run may mix spaces and tabs. The same `*` covers a
// global option before the subcommand. It also reads one argument as a
// separator, so a command whose own text names a push option is refused too; the
// reachable push forms are the plain ones below.
//
// A shell expands a `$` or a backtick before git sees the command, and no
// anchored rule can see the split or the substituted text, so the whole policy
// refuses both characters.
//
// A shell also hands git one command for a line continuation. The matcher
// normalizes a backslash to a slash in both the pattern and the command, so a
// continuation reads as a slash before a newline, and the push rule for it
// reaches both a continued line and a literal slash before a newline.
//
// git can take the refspec and the force flag from its own configuration,
// where a rule that reads only the command text cannot see them. A configuration
// write that names a push key, a force key, a mirror key or an alias is
// therefore refused too, whether the write is `git config` or the `-c
// key=value` form on the command line. The forms below also refuse the reads of
// those keys: a rule that admits a read would also admit a write appended to it,
// because a trailing `*` cannot stop before the next argument.
//
// The git configuration files decide what a push does, so a shell write to the
// repository's own file or to the user's own file is refused, by the directory
// spelling, the file-name prefix, the bare target and the spellings of that
// target, and the edit tool refuses the same files through its own map.
//
// The bound: a rule reads the command text, so a write performed inside a
// general-purpose program that this policy admits is outside these rules.
// That program cannot be narrowed by a text rule without refusing the ordinary
// use the fix workflow needs, so the allow list keeps it and this bound stands.
//
// The denies are installed after the `git push` allow, and the last matching
// rule decides. A ref that is deleted by name, with `--delete` or with an empty
// source in the refspec, is not a rewrite; the plain empty-source form carries
// no option, so these rules keep it.
const SECURITY_REMEDIATION_PUSH_HEAD = 'git*push';

// Each form pins the separator directly before the option and the `+`, and lets
// the `*` absorb any run before it, so a run of any length and any mix of
// spaces and tabs is covered.
//
// A shell joins adjacent quoted pieces into one argument, so a quote can split
// one token wherever it sits and no rule can bound the count. The whole policy
// therefore refuses both quote characters, installed last, so the split position
// never has to be named. The cost: a message, a stream edit or a path that
// carries a quote is refused too.
// The matcher rewrites a backslash to a slash, and a shell removes that
// backslash before git runs the command, so a word split by an escape reaches a
// rule as a slash inside the word. The subcommand words that carry a push or a
// configuration write are a fixed list, so every split position of each is named
// here, for every combination of positions a slash can occupy; nothing outside
// that list can split a word into one of them.
// `receive-pack` is left out: the plain push runs it rather than the agent, and
// enumerating every split position of a twelve-letter word costs more rules than
// the map can carry. `git*send-pack*` and every split of `send-pack` remain.
const SECURITY_REMEDIATION_SPLITTABLE_WORDS = ['git', 'push', 'send-pack', 'config'] as const;

// Every split count: the shell removes each escape, and the matcher rewrites the
// backslash that carried it to a slash, so one rule per position of the word is
// not enough. The set enumerates all subsets of the word's positions, so a word
// carries the slash at any combination of its letters.
const SECURITY_REMEDIATION_SPLIT_WORD_DENIED_PATTERNS =
  SECURITY_REMEDIATION_SPLITTABLE_WORDS.flatMap(word => {
    const splits: string[] = [];
    for (let mask = 1; mask < 1 << (word.length - 1); mask += 1) {
      let split = word.slice(0, 1);
      for (let index = 1; index < word.length; index += 1) {
        if ((mask & (1 << (index - 1))) !== 0) split += '/';
        split += word.slice(index, index + 1);
      }
      splits.push(split);
    }
    // A split of the command word itself must stay anchored to the command
    // start, or the rule would refuse any path that happens to contain those
    // characters. A split of a subcommand word sits inside the command, so it
    // takes a wildcard on each side.
    return splits.map(split => (word === 'git' ? `${split} *` : `*${split}*`));
  });

const SECURITY_REMEDIATION_PUSH_DENIED_PATTERNS = [
  `${SECURITY_REMEDIATION_PUSH_HEAD}* -*`,
  `${SECURITY_REMEDIATION_PUSH_HEAD}*\t-*`,
  `${SECURITY_REMEDIATION_PUSH_HEAD}* +*`,
  `${SECURITY_REMEDIATION_PUSH_HEAD}*\t+*`,
  // The matcher normalizes a backslash to a slash in both the pattern and the
  // command, so these rules reach a command that carries a backslash before the
  // option or the `+`. The same normalization makes the last rule reach a line
  // continuation, which a shell hands to git inside one command.
  `${SECURITY_REMEDIATION_PUSH_HEAD}*/-*`,
  `${SECURITY_REMEDIATION_PUSH_HEAD}*/+*`,
  `${SECURITY_REMEDIATION_PUSH_HEAD}*/\n*`,
  // A continuation joins the command for the shell, and after normalization it
  // is a slash before a newline at whatever offset it sits, so one rule covers
  // every split position.
  'git*/\n*',
  // The transport commands carry the same refspec and force options as the push
  // subcommand, and the plain push runs them, so the reachable push forms stay
  // the two plain subcommand forms below.
  'git*send-pack*',
  'git*receive-pack*',
  ...SECURITY_REMEDIATION_SPLIT_WORD_DENIED_PATTERNS,
];

// The repository's own directory name, written once as text and once for each
// glob spelling a shell would resolve to the same directory.
const SECURITY_REMEDIATION_GIT_DIR_SPELLINGS = ['.git', '.g?t', '.g*t'];

// The allowed programs that take the file they write as an argument. `uniq`
// writes its second argument and `sort` writes the file named by its output
// option. The general-purpose programs this policy also admits are handled
// separately: the search options that run another program or write a named file
// are refused below, `sort` has its own output option rules, and a program run
// from inside one of them stays outside a text rule.
const SECURITY_REMEDIATION_CONFIG_WRITE_TOOLS = ['cp', 'mv', 'sed', 'uniq', 'sort'];

// A shell joins adjacent quoted pieces into one argument, so the file name can
// carry a quote at any boundary between its letters and the shell still writes
// the plain name. Every letter boundary is named here for both quote characters,
// once for one quote pair and once for a doubled pair, so a joined segment of
// either kind is covered. A name that carries a quote pair on each of two
// boundaries stays outside these rules.
const SECURITY_REMEDIATION_CONFIG_NAME_QUOTED_PATTERNS = Array.from(
  { length: 'config'.length },
  (_, index) => {
    const prefix = 'config'.slice(0, index + 1);
    const suffix = 'config'.slice(index + 1);
    return ['"', "'"].flatMap(quote => [
      `${prefix}${quote}${suffix}`,
      `${prefix}${quote}${quote}${suffix}`,
    ]);
  }
).flat();

const SECURITY_REMEDIATION_GIT_CONFIG_DENIED_PATTERNS = [
  'git config *push*',
  'git config *force*',
  'git config *alias*',
  'git config *mirror*',
  'git config --add *',
  'git config --replace-all *',
  'git config --unset *',
  'git config -?* *push*',
  'git config -?* *force*',
  'git config -?* alias*',
  'git config -?* *mirror*',
  'git config -?* --add *',
  'git config -?* --replace-all *',
  'git config -?* --unset *',
  // A global option before the subcommand, e.g. `git -C <dir> config …`.
  'git -?* config *push*',
  'git -?* config *force*',
  'git -?* config alias*',
  'git -?* config *mirror*',
  'git -?* config --add *',
  'git -?* config --replace-all *',
  'git -?* config --unset *',
  'git -?* config -?* *push*',
  'git -?* config -?* *force*',
  'git -?* config -?* alias*',
  'git -?* config -?* *mirror*',
  'git -?* config -?* --add *',
  'git -?* config -?* --replace-all *',
  'git -?* config -?* --unset *',
  // An inline setting's argument is a dotted key or carries a `=` value, and its
  // letters are never named, so neither a spelling nor the case of a key can
  // escape. A `?` covers one separator, so a tab or a short run after `-c` is
  // included. The subcommands whose own `-c` takes a branch name are admitted
  // again below: the flag consumes the rest of its argument.
  'git*-c ?*.*',
  'git*-c ?*=*',
  'git*-c*.*=*',
  'git*-c*?=*',
  // The matcher rewrites a backslash to a slash and a shell removes it, so an
  // inline flag written with an escape reaches a rule as a slash before the `c`.
  // The rules above need the contiguous `-c`, so the escaped spelling is named
  // here.
  'git*-/c*.*',
  'git*-/c*?=*',
  'git*-/c*.*=*',
  // git reads the same configuration from the repository's own file, which a
  // shell command can rewrite directly. The CLI evaluates each shell node of a
  // line on its own and never evaluates a `cd` node against this map, so a rule
  // for `cd` would never run. These rules cover the write instead, by the path
  // it names: a path in the repository's own directory is refused by the
  // directory spelling and the file-name prefix, so `config`, `confi?` and
  // `con?ig` are all covered. The user's own configuration file is refused by
  // name. The bound: a write performed by a program this policy does not allow
  // is not covered here, and neither is a path spelled some other way; the edit
  // tool's own map denies the same file.
  // A shell joins adjacent quoted pieces into one argument, so a name can carry
  // a quote at any of its letter boundaries. Each boundary is named, once for
  // each quote character, and the three rules below then cover the same names
  // plus a quote before the name or inside it. A name that carries two quote
  // pairs at once stays outside these rules.
  // A repeated or dot separator reaches the same file, so the slash directly
  // after the directory spelling is written literally and the run after it is
  // taken as a `*`, which covers any number of slashes, any dot segment and any
  // length. The separator cannot be a `*` itself: that would also reach
  // `.github/…` and any plain `git/…` source directory.
  ...SECURITY_REMEDIATION_GIT_DIR_SPELLINGS.flatMap(spelling => [
    `*${spelling}/*c*`,
    `*${spelling}/*"c*`,
    `*${spelling}/*'c*`,
  ]),
  // A `cd` node is never evaluated, so a write whose target is the bare name
  // cannot be classified by its directory. These rules refuse that target by
  // name, at the cost of refusing a legitimate write to a file or directory
  // named `config`.
  ...SECURITY_REMEDIATION_CONFIG_WRITE_TOOLS.flatMap(tool => [
    `${tool} *config`,
    `${tool} *confi?`,
    // The same target written with a one-character glob or a quoted segment.
    // The separator before it may be a space, a tab or a run, so it takes `*`.
    `${tool} *con?ig`,
    `${tool} *c?nfig`,
    `${tool} *"config"*`,
    `${tool} *'config'*`,
    `${tool} *"confi?"*`,
    `${tool} *'confi?'*`,
    `${tool} *"con?ig"*`,
    `${tool} *"con"*`,
    `${tool} *'con'*`,
    // The same target with a quote joined inside the name at one boundary.
    ...SECURITY_REMEDIATION_CONFIG_NAME_QUOTED_PATTERNS.map(spelling => `${tool} *${spelling}*`),
  ]),
  // The subcommand form compares a key without regard to case, so a rule names
  // the upper-case spelling as well as the lower-case one. The `include` key
  // reads another file as configuration, so a write to it is refused as well.
  ...['PUSH', 'FORCE', 'ALIAS', 'MIRROR', 'INCLUDE'].flatMap(key => [
    `git config *.${key}*`,
    `git -?* config *.${key}*`,
  ]),
  'git config *include*',
  'git -?* config *include*',
  // A configuration read names one key and a write names the key and its value,
  // so the write form is one rule whatever the key is called or however it is
  // cased. The final `?` keeps the rule from ending in ` *`, which the builder
  // would compile as an optional group that also matches the read form.
  'git*config * *?',
  'git*-?* config * *?',
  // The allowed search programs run another program or write a named file
  // through these options, so each is refused, as the review policy already does.
  // `sort` writes the file named by its output option, so that option is refused
  // at each position it can take. The option is named with its separator, because
  // a bare `-o` inside a file name is not an option. A short-option bundle cannot
  // be bounded by a rule, so a bundle spelling keeps no deny of its own; a write
  // to a git configuration file is refused by the target rules below for every
  // option spelling.
  'sort -o *',
  'sort * -o *',
  'sort -o\t*',
  'sort * -o\t*',
  // The option may take its file attached, as `-oconfig` and `-o\tconfig`.
  'sort -o?*',
  'sort * -o?*',
  'sort --output*',
  'sort * --output*',
  // The only long option of `sort` that starts with `o` is `--output`, so the
  // abbreviation has exactly one meaning and a prefix is refused here.
  'sort --o*',
  'sort * --o*',
  'find *-exec*',
  'find *-execdir*',
  'find *-ok*',
  'find *-delete*',
  'find *-fprint*',
  'find *-fls*',
  // A tab is one separator, so the inline-setting rules name it as the space
  // rules do.
  'git*-c\t?*.*',
  'git*-c\t?*=*',
  // One rule per operator absorbs the whole run before the target, so any
  // spacing or tab is covered. A rule reads the command text the runtime
  // classifies, which for a compound line is one node at a time and not the
  // redirection that node carries, so that redirection stays outside these
  // rules; a write whose target is an argument, such as a copy or a move, keeps
  // its target in that text and stays covered.
  //
  // The shell strips the quote before the write, so the target is matched with a
  // quote at each letter boundary as well as at its start.
  '*>*config',
  '*>*confi?',
  ...['"', "'"].map(quote => `*>*${quote}config*`),
  ...SECURITY_REMEDIATION_CONFIG_NAME_QUOTED_PATTERNS.map(spelling => `*>*${spelling}*`),
  '*gitconfig*',
  '*>*gitcon*',
];

// Installed after the denies, and only for the branch-creation form, whose `-c`
// copies a branch and consumes its arguments.
const SECURITY_REMEDIATION_GIT_INLINE_ALLOWED_AFTER_DENIED = [
  'git switch -c *',
  'git branch -c *',
  'git -?* switch -c *',
  'git -?* branch -c *',
];

// The branch-creation rules above take a `*` before the subcommand, so that `*`
// can absorb a global option and the inline setting it carries. These rules are
// installed after those allows, so a command that carries an inline setting and
// then a branch-creation form takes the setting's decision again. Each rule takes
// a `*` wherever a separator run can sit, so a setting written with a tab or a
// mixed run is included. Each rule also names the setting's own argument, a key
// with a dot or a key with a value, so a branch name that merely carries a
// subcommand word keeps the allow above.
const SECURITY_REMEDIATION_GIT_INLINE_DENIED_AFTER_ALLOWED = [
  'git*-c*.*switch*',
  'git*-c*=*switch*',
  'git*-c*.*branch*',
  'git*-c*=*branch*',
  // The matcher rewrites a backslash to a slash and a shell removes it, so an
  // inline flag written with an escape reaches a rule as a slash before the `c`.
  // The rules above need the contiguous `-c`, so the escaped spelling is named
  // here as well as in the deny set.
  'git*-/c*',
];

const SECURITY_REMEDIATION_DENIED_COMMAND_PATTERNS = [
  ...RG_PRE_DENIED_PATTERNS,
  'git reset --hard',
  'git clean',
  ...SECURITY_REMEDIATION_PUSH_DENIED_PATTERNS,
  ...SECURITY_REMEDIATION_GIT_CONFIG_DENIED_PATTERNS,
  'git remote set-url',
  'git tag',
  'git worktree',
  'git stash',
  'gh pr merge',
  'gh pr close',
  'gh pr edit',
  'gh pr checkout',
  'gh auth',
  'gh repo',
  'gh secret',
  'curl',
  'wget',
  'ssh',
  'scp',
  'rsync',
  'docker',
  'kubectl',
  'wrangler',
  'vercel',
];

export type CommandGuardPolicy = {
  policyName: string;
  allowed: string[];
  exactAllowed?: string[];
  denied: string[];
  allowedAfterDenied?: string[];
  deniedAfterAllowedOverrides?: string[];
  allowedAfterOverrides?: string[];
  terminalDenied?: string[];
  defaultDeny?: boolean;
};

export function getCommandGuardPolicy(
  createdOnPlatform?: string,
  platform?: 'github' | 'gitlab' | 'bitbucket',
  bitbucketReviewId?: string,
  githubPullRequest?: GitHubPullRequestReadTarget
): CommandGuardPolicy | null {
  if (createdOnPlatform === 'security-agent') {
    return {
      policyName: 'security-agent-read-only',
      allowed: SECURITY_AGENT_ALLOWED_COMMANDS,
      denied: [...DEFAULT_DENIED_COMMAND_PATTERNS, ...SECURITY_AGENT_DENIED_COMMAND_PATTERNS],
      terminalDenied: SECURITY_AGENT_SHELL_SYNTAX_DENIES,
      defaultDeny: true,
    };
  }

  if (createdOnPlatform === 'security-remediation') {
    return {
      policyName: 'security-remediation-pr',
      allowed: SECURITY_REMEDIATION_ALLOWED_COMMANDS,
      denied: [...DEFAULT_DENIED_COMMAND_PATTERNS, ...SECURITY_REMEDIATION_DENIED_COMMAND_PATTERNS],
      allowedAfterDenied: SECURITY_REMEDIATION_GIT_INLINE_ALLOWED_AFTER_DENIED,
      deniedAfterAllowedOverrides: SECURITY_REMEDIATION_GIT_INLINE_DENIED_AFTER_ALLOWED,
      // A shell expands a `$` or a backtick before git sees the command, so the
      // text a rule reads is not the text git runs, and it joins quoted pieces
      // before the command runs. Installed last, so these rules decide every
      // command that carries one of these characters.
      terminalDenied: ['*$*', '*`*', "*'*", '*"*', '*{*..*}*', '*{*,*}*'],
    };
  }

  if (isCodeReviewReplayOrigin(createdOnPlatform)) {
    return {
      policyName: 'code-review-replay-read-only',
      allowed: CODE_REVIEW_REPLAY_ALLOWED_COMMANDS,
      denied: [
        ...DEFAULT_DENIED_COMMAND_PATTERNS,
        ...CODE_REVIEW_REPLAY_DENIED_COMMAND_PATTERNS,
        'git',
      ],
      allowedAfterDenied: [
        ...CODE_REVIEW_REPLAY_GIT_READ_SUBCOMMANDS.flatMap(subcommand => [
          `git ${subcommand}`,
          `git ${subcommand} *`,
        ]),
        ...CODE_REVIEW_REPLAY_UNIQ_SINGLE_FILE_ALLOWED_PATTERNS,
      ],
      deniedAfterAllowedOverrides: [
        ...CODE_REVIEW_REPLAY_GIT_READ_DENIED_OPTION_PATTERNS,
        ...CODE_REVIEW_REPLAY_PATH_DENIED_PATTERNS,
        ...CODE_REVIEW_REPLAY_UNIQ_TWO_OPERAND_DENIED_PATTERNS,
        ...CODE_REVIEW_REPLAY_WRITE_REDIRECT_DENIED_PATTERNS,
        ...CODE_REVIEW_REPLAY_GIT_DIR_REDIRECT_DENIED_PATTERNS,
      ],
      allowedAfterOverrides: CODE_REVIEW_REPLAY_UNIQ_MULTI_SINGLE_FILE_ALLOWED_PATTERNS,
      // A shell expands `$` and a backtick before a command runs. The replay
      // wrapper shell carries session credentials, so reject both characters.
      terminalDenied: ['*$*', '*`*', ...CODE_REVIEW_REPLAY_UNIQ_MULTI_TWO_OPERAND_DENIED_PATTERNS],
      defaultDeny: true,
    };
  }

  if (isUnattendedReadOnlyReviewOrigin(createdOnPlatform)) {
    if (platform === 'bitbucket') {
      const exactAllowed = bitbucketReviewId
        ? bitbucketCodeReviewAllowedCommands(bitbucketReviewId)
        : [];
      return {
        policyName: 'bitbucket-code-review-read-only',
        allowed: [],
        exactAllowed,
        denied: bitbucketReviewId ? bitbucketCodeReviewDeniedCommands(bitbucketReviewId) : [],
        allowedAfterDenied: bitbucketReviewId
          ? BITBUCKET_CODE_REVIEW_DIFF_NAME_ONLY_ALLOWED_COMMANDS
          : [],
        deniedAfterAllowedOverrides: bitbucketReviewId
          ? BITBUCKET_CODE_REVIEW_DIFF_NAME_ONLY_DENIED_COMMANDS
          : [],
        terminalDenied: BITBUCKET_CODE_REVIEW_SHELL_SYNTAX_DENIES,
        defaultDeny: true,
      };
    }
    const pullRequestRead =
      platform === 'github' && githubPullRequest !== undefined
        ? githubPullRequestReadCommand(githubPullRequest)
        : undefined;
    return {
      policyName: 'code-review-read-only',
      allowed: CODE_REVIEW_ALLOWED_COMMANDS,
      exactAllowed: pullRequestRead === undefined ? [] : [pullRequestRead],
      denied: [
        ...DEFAULT_DENIED_COMMAND_PATTERNS,
        ...CODE_REVIEW_DENIED_COMMAND_PATTERNS,
        ...CODE_REVIEW_GH_API_WRITE_FLAG_DENIED_PATTERNS,
        ...CODE_REVIEW_PUBLICATION_SHAPED_REDIRECT_DENIED_PATTERNS,
        ...CODE_REVIEW_WRITE_REDIRECT_DENIED_PATTERNS,
        'git',
      ],
      // The read set and exact heredoc publication forms are installed after
      // the git, write-flag, and redirect denials, so legitimate review heredoc
      // bodies mentioning prose like `rm -f`, `--force`, `.get(`, or `.git/`
      // stay allowed. All read-option, git-redirect, heredoc path-injection,
      // and inline-redirect denials are installed after them so they always
      // win.
      allowedAfterDenied: [
        ...CODE_REVIEW_GIT_READ_SUBCOMMANDS.flatMap(subcommand => [
          `git ${subcommand}`,
          `git ${subcommand} *`,
        ]),
        ...CODE_REVIEW_HEREDOC_PUBLICATION_ALLOWED_COMMANDS,
      ],
      deniedAfterAllowedOverrides: [
        ...CODE_REVIEW_GIT_READ_DENIED_OPTION_PATTERNS,
        ...CODE_REVIEW_GIT_READ_WRITE_REDIRECT_DENIED_PATTERNS,
        ...CODE_REVIEW_GH_API_HEREDOC_PATH_INJECTION_DENIED_PATTERNS,
        ...CODE_REVIEW_PUBLICATION_INLINE_REDIRECT_DENIED_PATTERNS,
      ],
    };
  }

  return null;
}

export function buildCommandGuardBashPermissions(
  commandGuardPolicy: CommandGuardPolicy
): Record<string, 'allow' | 'deny'> {
  // Denies are inserted after allows so exact duplicates still fail closed;
  // more-specific denied sub-commands also override broader allowed commands in the CLI matcher.
  const bashPermissions: Record<string, 'allow' | 'deny'> = {};
  if (commandGuardPolicy.defaultDeny) {
    bashPermissions['*'] = 'deny';
  }
  // A rule ending in `*` already matches every command its optional-argument
  // ` *` variant matches: the matcher compiles a trailing ` *` as `( .*)?`,
  // which a trailing `*` already absorbs. Skipping the redundant entry halves
  // the serialized map and keeps it below Linux's per-argument MAX_ARG_STRLEN
  // limit when the permission JSON is passed through KILO_CONFIG_CONTENT.
  const applyRule = (cmd: string, action: 'allow' | 'deny') => {
    bashPermissions[cmd] = action;
    if (!cmd.endsWith('*')) bashPermissions[`${cmd} *`] = action;
  };
  for (const cmd of commandGuardPolicy.allowed) applyRule(cmd, 'allow');
  for (const cmd of commandGuardPolicy.exactAllowed ?? []) {
    bashPermissions[cmd] = 'allow';
  }
  for (const cmd of commandGuardPolicy.denied) applyRule(cmd, 'deny');
  for (const cmd of commandGuardPolicy.allowedAfterDenied ?? []) {
    bashPermissions[cmd] = 'allow';
  }
  for (const cmd of commandGuardPolicy.deniedAfterAllowedOverrides ?? []) applyRule(cmd, 'deny');
  for (const cmd of commandGuardPolicy.allowedAfterOverrides ?? []) applyRule(cmd, 'allow');
  for (const cmd of commandGuardPolicy.terminalDenied ?? []) applyRule(cmd, 'deny');
  return bashPermissions;
}

export type CommandGuardPermission = 'allow' | 'deny' | Record<string, 'allow' | 'deny'>;

export function getCommandGuardPermissions(
  policy: CommandGuardPolicy,
  workspacePath: string,
  bitbucketReviewId?: string
): Record<string, CommandGuardPermission> {
  const bitbucketReviewPolicy = policy.policyName === 'bitbucket-code-review-read-only';
  const securityRemediationPolicy = policy.policyName === 'security-remediation-pr';
  const securityAgentPolicy = policy.policyName === 'security-agent-read-only';
  const replayReviewPolicy = policy.policyName === 'code-review-replay-read-only';
  return {
    ...(replayReviewPolicy ? { external_directory: 'deny' } : {}),
    edit: securityRemediationPolicy
      ? // The edit tool writes any path without a shell command, and git reads
        // its configuration from both the repository's own file and the user's
        // file, so both stay out of reach while every other path stays writable.
        {
          '*': 'allow',
          '.git': 'deny',
          '.git/*': 'deny',
          '*.git': 'deny',
          '*.git/*': 'deny',
          '.g?t': 'deny',
          '.g?t/*': 'deny',
          '.g*t': 'deny',
          '.g*t/*': 'deny',
          '*gitconfig*': 'deny',
          '*/.git/config*': 'deny',
          // The user-level file also lives under the XDG config directory, which
          // is named with its dot so an ordinary `git/` source directory stays
          // editable.
          '*/.config/git/config*': 'deny',
        }
      : bitbucketReviewPolicy && bitbucketReviewId
        ? {
            '*': 'deny',
            // Kilo v1 resolves a path outside the worktree to its worktree-relative
            // spelling; Kilo v2 resolves it to its absolute spelling. Allow the one
            // per-review scratch directory in both forms, so either harness can write
            // the JSON without pinning a single file name. Both forms are exposed to
            // the CLI's backslash normalization: a worktree file name can start with a
            // backslash and normalize into either form. The CLI owns that path
            // authorization. Do not add more scratch rules here.
            [`${relative(workspacePath, bitbucketReviewScratchDirectory(bitbucketReviewId))}/*`]:
              'allow',
            [`${bitbucketReviewScratchDirectory(bitbucketReviewId)}/*`]: 'allow',
          }
        : 'deny',
    bash: buildCommandGuardBashPermissions(policy),
    ...(bitbucketReviewPolicy ? { task: 'deny', lsp: 'deny' } : {}),
    ...(securityAgentPolicy ? { read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny' } } : {}),
    webfetch: 'deny',
    websearch: 'deny',
    codesearch: 'deny',
    todowrite: 'allow',
    todoread: 'allow',
  };
}

export { matchesKiloPermissionPattern };

// The runtime classifies a shell call per parsed command node: the CLI collects
// one pattern for each command in the call and refuses the call when one
// pattern resolves to deny. This resolver classifies the command text of a
// single node with the same pattern rules, so a caller passes one node's text
// and never a joined shell line.
export function resolveCommandGuardBashPermission(
  permissions: Record<string, string>,
  command: string
): string | undefined {
  let result: string | undefined;
  for (const [pattern, action] of Object.entries(permissions)) {
    if (matchesKiloPermissionPattern(command, pattern)) result = action;
  }
  return result;
}
