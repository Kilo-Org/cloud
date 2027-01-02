import { z } from 'zod';

function deny(): never {
  throw new Error('Review operation denied');
}
function requireAllowed(ok: unknown): asserts ok {
  if (!ok) deny();
}
const name = z
  .string()
  .regex(/^[\w.-]+$/)
  .refine(s => s !== '.' && s !== '..');
const id = z.int().positive();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const path = z
  .string()
  .min(1)
  .refine(
    s =>
      !s.startsWith('/') &&
      !s.includes('\\') &&
      !s.includes('\0') &&
      !s.split('/').some(part => part === '..' || part === '.git')
  );
export const reviewTarget = z.discriminatedUnion('platform', [
  z.strictObject({
    platform: z.literal('github'),
    owner: name,
    repo: name,
    pullNumber: id,
    head: sha,
    summary: z
      .union([z.literal('publisher'), z.strictObject({ legacyCommentId: id.nullable() })])
      .default('publisher'),
  }),
  z.strictObject({
    platform: z.literal('gitlab'),
    projectPath: z
      .string()
      .refine(s => s.includes('/') && s.split('/').every(p => name.safeParse(p).success)),
    mrIid: id,
    noteId: id.optional(),
  }),
]);
export type ReviewTarget = z.input<typeof reviewTarget>;
const message = z.string().trim().min(1);
const note = z.strictObject({ body: message });
const position = z.strictObject({
  position_type: z.literal('text'),
  base_sha: sha,
  start_sha: sha,
  head_sha: sha,
});
const added = { new_path: path, new_line: id };
const removed = { old_path: path, old_line: id };
const discussion = note.extend({
  position: z
    .union([
      position.extend({ ...added, old_path: path.optional() }),
      position.extend({ ...removed, new_path: path.optional() }),
      position.extend({ ...added, ...removed }),
    ])
    .optional(),
});
const inline = z.strictObject({
  event: z.literal('COMMENT'),
  commit_id: sha,
  body: z.string().optional(),
  comments: z
    .array(z.strictObject({ path, line: id, side: z.literal('RIGHT'), body: message }))
    .min(1),
});
const programs = z.enum([
  'rg',
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'find',
  'sed',
  'awk',
  'sort',
  'echo',
  'jq',
  'cut',
  'grep',
]);
export type ReviewOperation =
  | { kind: 'workspace'; program: z.infer<typeof programs>; argv: string[]; paths: string[] }
  | { kind: 'git'; argv: string[] }
  | { kind: 'refresh'; action: 'fetch' | 'pull' }
  | {
      kind: 'read';
      endpoint: string;
      paginate?: boolean;
      filter?: string;
      format?: 'diff' | 'patch';
    }
  | { kind: 'inline'; endpoint: string; body: z.infer<typeof inline> }
  | { kind: 'summary'; method: 'POST' | 'PATCH'; endpoint: string; body: z.infer<typeof note> }
  | { kind: 'note'; method: 'POST' | 'PUT'; endpoint: string; body: z.infer<typeof note> }
  | { kind: 'discussion'; method: 'POST'; endpoint: string; body: z.infer<typeof discussion> };

// No shell expansion, escape processing, or concatenation of word fragments.
function words(line: string) {
  const stages: string[][] = [[]];
  const token =
    /[ \t]+|\||(?:--grep=|-G|--field-separator=)?(?:'([^']*)'|"([^"]*)")|(?!~)(?:[^\s'"`$\\;&|<>(){}*?!~#]|~(?=\d))+/gy;
  for (let i = 0; i < line.length;) {
    const match = token.exec(line);
    requireAllowed(match);
    i = token.lastIndex;
    if (!match[0].trim()) continue;
    if (match[0] === '|') {
      stages.push([]);
      continue;
    }
    requireAllowed(i === line.length || /[ \t|]/.test(line[i]));
    const quoted = match[1] ?? match[2];
    const value = quoted === undefined ? match[0] : match[0].slice(0, -quoted.length - 2) + quoted;
    requireAllowed(!/`|\$(?!$|\d+\})/.test(value) && !match[2]?.includes('\\"'));
    const stage = stages[stages.length - 1];
    if (
      stage[0] === 'rg' &&
      quoted?.startsWith('-') &&
      quoted !== '--' &&
      !quoted.startsWith('--pre') &&
      stage.slice(1).every(flag => options.rg.test(flag))
    )
      stage.push('-e');
    stage.push(value);
  }
  requireAllowed(stages.length <= 8 && stages.every(s => s.length > 0));
  return stages;
}
const options = {
  ls: /^-[alh1d]+$/,
  cat: /^-[nb]+$/,
  head: /^-(?:n?\d{1,6})$/,
  tail: /^-(?:n?\d{1,6})$/,
  wc: /^-[clmw]+$/,
  sort: /^(?:-[runV]+|-k\d+|--random-sort|--version-sort|--field-separator=.)$/,
  rg: /^(?:-[inFwlc]+|--pretty|--pcre2|--files|--line-number|--fixed-strings)$/,
};
function workspace([exe, ...args]: string[], pipe: boolean): ReviewOperation {
  const program = programs.parse(exe);
  const argv: string[] = [];
  const take = () => args.shift() ?? deny();
  if (program === 'echo') {
    requireAllowed(!pipe);
    return { kind: 'workspace', program, argv: args, paths: [] };
  }
  if (program === 'find') {
    requireAllowed(!pipe);
    const root = take();
    requireAllowed(!root.startsWith('-'));
    argv.push(root);
    while (args.length) {
      const op = take();
      requireAllowed(
        ['-name', '-iname', '-regex', '-type', '-maxdepth', '-mindepth', '-print'].includes(op)
      );
      argv.push(op);
      if (op !== '-print') argv.push(take());
    }
    return { kind: 'workspace', program, argv, paths: [root] };
  }
  if (program === 'grep') {
    if (args[0] === '-rn') {
      take();
      if (pipe) argv.push('-n');
      else argv.push('-rn', '--exclude-dir=.git');
    } else requireAllowed(!args[0]?.startsWith('-'));
    argv.push('-e', take());
  } else if (program === 'cut') {
    requireAllowed(take() === '-d,' && take() === '-f1');
    argv.push('-d,', '-f1');
  } else if (program === 'sed') {
    requireAllowed(take() === '-n');
    const expr = take();
    requireAllowed(/^\d+(?:,\d+)?p$/.test(expr));
    argv.push('-n', expr);
  } else if (program === 'awk') {
    const expr = take();
    requireAllowed(/^(?:NR>=\d+ && NR<=\d+ )?\{print(?: \$\d+)?\}$/.test(expr));
    argv.push(expr);
  } else if (program === 'jq') {
    requireAllowed(take() === '.');
    argv.push('.');
  } else {
    while (args[0]?.startsWith('-')) {
      if (program === 'rg' && ['-e', '--'].includes(args[0])) {
        take();
        break;
      }
      const flag = take();
      if ((program === 'head' || program === 'tail') && flag === '-n') {
        const n = take();
        requireAllowed(/^\d{1,6}$/.test(n));
        argv.push(flag, n);
        continue;
      }
      requireAllowed(options[program].test(flag));
      argv.push(flag);
    }
    if (program === 'rg' && !argv.includes('--files')) argv.push('-e', take());
    if (program === 'rg' && !pipe && !args.length) args.push('.');
  }
  requireAllowed(!pipe || args.length === 0);
  requireAllowed(args.every(p => !p.startsWith('-') && !p.includes('=')));
  if (program !== 'awk' && program !== 'jq') argv.push('--');
  return { kind: 'workspace', program, argv: [...argv, ...args], paths: args };
}
const gitFlags = new Map([
  [
    'diff',
    /^(?:--(?:stat|shortstat|name-only|name-status|no-ext-diff|no-textconv|check|numstat)|-U\d+|-G.+)$/,
  ],
  ['show', /^(?:--(?:stat|name-only|oneline|no-ext-diff|no-textconv)|-s)$/],
  ['log', /^(?:--(?:stat|oneline|name-only|no-ext-diff|no-textconv|grep=.+)|-\d+)$/],
  ['status', /^(?:--porcelain|--short|-s)$/],
  ['rev-parse', /^--(?:verify|short|show-toplevel)$/],
  ['merge-base', /^--is-ancestor$/],
  ['branch', /^(?:--list|--show-current|-a|-r)$/],
  ['ls-files', /^(?:--cached|--modified|-m)$/],
]);
function git([sub, ...args]: string[]): ReviewOperation {
  if (sub === 'fetch' || sub === 'pull') {
    requireAllowed(
      (sub === 'fetch'
        ? /^(?:--(?:prune|unshallow|update-head-ok|update-shallow) )?origin(?: main)?$/
        : /^(?:origin main|--ff-only)?$/
      ).test(args.join(' '))
    );
    return { kind: 'refresh', action: sub };
  }
  const flags = gitFlags.get(sub);
  requireAllowed(flags);
  let paths = false;
  for (const a of args) {
    if (paths) path.parse(a);
    else if (a === '--') {
      requireAllowed(['diff', 'log', 'show', 'status', 'ls-files'].includes(sub));
      paths = true;
    } else if (a.startsWith('-')) requireAllowed(flags.test(a));
    else
      requireAllowed(
        sub !== 'branch' &&
          /^[\w./:@~^+-]+$/.test(a) &&
          !a.startsWith('/') &&
          !a.split('/').includes('..')
      );
  }
  return { kind: 'git', argv: [sub, ...args] };
}
function github(
  args: string[],
  target: Extract<z.output<typeof reviewTarget>, { platform: 'github' }>,
  data: unknown
): ReviewOperation {
  const repo = `${target.owner}/${target.repo}`;
  const pr = `repos/${repo}/pulls/${target.pullNumber}`;
  const issues = `repos/${repo}/issues/${target.pullNumber}/comments`;
  const [tool, endpoint, ...rest] = args;
  if (tool === 'pr' && data === undefined) {
    requireAllowed(rest.shift() === String(target.pullNumber));
    if (rest[0] === '--repo') {
      rest.shift();
      requireAllowed(rest.shift() === repo);
    }
    if (endpoint === 'diff') {
      if (!rest.length) return { kind: 'read', endpoint: pr, format: 'diff' };
      if (rest.length === 1 && rest[0] === '--name-only')
        return { kind: 'read', endpoint: pr + '/files', paginate: true, filter: '.[].filename' };
      requireAllowed(rest.length === 3 && rest.join(' ') === '--patch --color never');
      return { kind: 'read', endpoint: pr, format: 'patch' };
    }
    requireAllowed(endpoint === 'view' && rest.length === 2 && rest[0] === '--json');
    const fields = new Map([
      ['number', '.number'],
      ['title', '.title'],
      ['body', '.body'],
      ['author', '{login:.user.login}'],
      ['state', '(.state|ascii_upcase)'],
      ['isDraft', '.draft'],
      ['baseRefName', '.base.ref'],
      ['baseRefOid', '.base.sha'],
      ['headRefName', '.head.ref'],
      ['headRefOid', '.head.sha'],
      ['url', '.html_url'],
    ]);
    const projection = rest[1].split(',').map(k => `${k}:${fields.get(k) ?? deny()}`);
    return { kind: 'read', endpoint: pr, filter: `{${projection.join(',')}}` };
  }
  requireAllowed(tool === 'api');
  if (data === undefined) {
    if (endpoint === pr && !rest.length) return { kind: 'read', endpoint };
    requireAllowed([issues, pr + '/reviews', pr + '/comments'].includes(endpoint));
    if (rest.length === 2 && rest[0] === '-H' && rest[1] === 'Accept: application/vnd.github+json')
      return { kind: 'read', endpoint };
    const paginate = rest[0] === '--paginate';
    if (paginate) rest.shift();
    if (!rest.length) return { kind: 'read', endpoint, paginate };
    const filter = rest[1];
    requireAllowed(
      rest.length === 2 &&
        rest[0] === '--jq' &&
        /^\.\[\] \| (?:\{(?:[a-z_]+(?::\.user\.login)?)(?:, *(?:[a-z_]+(?::\.user\.login)?))*\}|\(\.body \/\/ ""\)|select\(\.(?:path|body) \| (?:startswith|contains|test)\("[\w/.-]+"\)\))$/.test(
          filter
        )
    );
    return { kind: 'read', endpoint, paginate, filter };
  }
  requireAllowed(rest.pop() === '-' && rest.pop() === '--input');
  if (endpoint === pr + '/reviews' && !rest.length) {
    const body = inline.parse(data);
    requireAllowed(body.commit_id === target.head);
    return { kind: 'inline', endpoint, body };
  }
  requireAllowed(target.summary !== 'publisher');
  const commentId = target.summary.legacyCommentId;
  if (commentId === null) requireAllowed(endpoint === issues && !rest.length);
  else
    requireAllowed(
      endpoint === `repos/${repo}/issues/comments/${commentId}` &&
        rest.length === 2 &&
        rest[0] === '-X' &&
        rest[1] === 'PATCH'
    );
  return {
    kind: 'summary',
    endpoint,
    method: commentId ? 'PATCH' : 'POST',
    body: note.parse(data),
  };
}
function gitlab(
  [tool, action, ...args]: string[],
  t: Extract<ReviewTarget, { platform: 'gitlab' }>,
  data: unknown
): ReviewOperation {
  const base = `projects/${encodeURIComponent(t.projectPath)}/merge_requests/${t.mrIid}`;
  if (tool === 'mr' && data === undefined) {
    requireAllowed(args.shift() === String(t.mrIid));
    if (action === 'view' && args.length === 1 && args[0] === '--comments')
      return { kind: 'read', endpoint: base + '/discussions', paginate: true };
    requireAllowed(!args.length && (action === 'view' || action === 'diff'));
    return {
      kind: 'read',
      endpoint: base + (action === 'diff' ? '/diffs' : ''),
      paginate: action === 'diff',
    };
  }
  requireAllowed(tool === 'api');
  const method = action === '--method' ? args.shift() : 'GET';
  const raw = action === '--method' ? args.shift() : action;
  requireAllowed(raw);
  const endpoint = raw.replace(
    `projects/${t.projectPath}/`,
    `projects/${encodeURIComponent(t.projectPath)}/`
  );
  if (method === 'GET' && data === undefined) {
    requireAllowed(
      [base, base + '/notes', base + '/discussions', base + '/diffs'].includes(endpoint) &&
        (!args.length || (args.length === 1 && args[0] === '--paginate'))
    );
    return { kind: 'read', endpoint, paginate: args.length === 1 };
  }
  if (args[0] === '-H') {
    args.shift();
    requireAllowed(args.shift() === 'Content-Type: application/json');
  }
  requireAllowed(args.length === 2 && args[0] === '--input' && args[1] === '-');
  if (method === 'POST' && endpoint === base + '/discussions')
    return { kind: 'discussion', endpoint, method, body: discussion.parse(data) };
  requireAllowed(
    (method === 'POST' && endpoint === base + '/notes') ||
      (method === 'PUT' && t.noteId && endpoint === base + '/notes/' + t.noteId)
  );
  return { kind: 'note', endpoint, method, body: note.parse(data) };
}
/**
 * Parse data, not shell syntax. A pipeline has up to eight validated stages: a workspace
 * or Git read, then stdin-only workspace filters. Refresh and forge operations run alone.
 * Options are per program (e.g. rg -i/-c and wc -c, not sed -i or git -c). Forge writes
 * take --input - with a single-quoted JSON heredoc; only bound endpoints and methods
 * are accepted, including GitLab --method POST/PUT and legacy GitHub -X PATCH.
 */
export function parseReviewOperations(command: string, trusted?: ReviewTarget): ReviewOperation[] {
  requireAllowed(command.length <= 131072 && !/[\0\r]/.test(command));
  const target = trusted && reviewTarget.parse(trusted);
  const doc = /[ \t]<<[ \t]*'([A-Za-z_][\w]*)'\n([\s\S]*)\n\1\n?$/.exec(command);
  const data: unknown = doc ? JSON.parse(doc[2]) : undefined;
  const line = (doc ? command.slice(0, doc.index) : command).replaceAll('\\\n ', ' ');
  requireAllowed(!line.includes('\n'));
  const stages = words(line);
  return stages.map(([exe, ...args], i) => {
    if (exe === 'gh' || exe === 'glab') {
      requireAllowed(stages.length === 1);
      if (exe === 'gh' && target?.platform === 'github') return github(args, target, data);
      if (exe === 'glab' && target?.platform === 'gitlab') return gitlab(args, target, data);
      deny();
    }
    requireAllowed(!doc);
    if (exe === 'git') {
      requireAllowed(!i);
      const op = git(args);
      requireAllowed(op.kind !== 'refresh' || stages.length === 1);
      return op;
    }
    const op = workspace([exe, ...args], i > 0);
    if (op.kind === 'workspace') op.paths.forEach(p => path.parse(p));
    return op;
  });
}
