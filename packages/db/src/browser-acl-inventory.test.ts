import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { expect, it } from '@jest/globals';

const root = resolve(__dirname, '../../..');
const migration = 'packages/db/src/migrations/0392_restrict_web_browser_readers.sql';
const target = 'public.web_browser_authorities, public.web_browser_continuations';
const identifier = '(?:[a-z_][a-z0-9_$]*|"(?:[^"]|"")+")';
const identifiers = `${identifier}(?:\\s*,\\s*${identifier})*`;
const privilege =
  '(?:all(?:\\s+privileges)?|select|insert|update|delete|truncate|references|trigger|maintain)';
const privileges = `${privilege}(?:\\s*,\\s*${privilege})*`;
const auditedGeneratedFixture = 'services/auto-routing-benchmark/src/datasets/probe-transcripts.ts';
const leaseSetup = 'services/sts/sql/leases/setup.sql';
const leaseReader = 'kilo_lease_replica_read';

// Pin the entire producer, not a SQL template: declarations, format arguments, branches and
// callers in the source can all change what actually gets executed. Review that scope before
// adding or updating a fingerprint. Only the setup catalog loop contributes a broad grantee.
const reviewedSqlProducers = new Map([
  // Fixed partition DDL; no grants.
  [
    'packages/db/src/migrations/0323_enkrypt_usage.sql',
    '27b533cd77ba30ab78bfac5f53ec6d0a9b60d794358ff40e307a2c9b7e515eba',
  ],
  [
    'packages/db/src/migrations/0372_webhook_events_partitioned.sql',
    '92f117d4351bfc23f44e055fe3c3b8e1ae1cfc98c55a8d5c1ff53b786337455a',
  ],
  // Quoted CREATE/ALTER ROLE; postgres membership to the fixed proxy login is static.
  [
    'services/migration-proxy/sql/setup-login.sql',
    '489313f6cbfe9f5b94e4eab5d7d0ac627b38cc241749073944e052e9af836880',
  ],
  // Disposable ACL matrix: dynamic SET ROLE and read/write probes, no dynamic grants.
  [
    'services/sts/sql/leases/browser-acl-matrix.sql',
    '0c56ce71a956a2a3aa7f558a904b3b1bece17236413326e7bab419c5e1c1343a',
  ],
  [
    'services/sts/sql/leases/remove-ci-migration-trial.sql',
    '8713de6555adc43e3804176d4164f41200b42f7a1aefbbc251a14aa6b4bf8e18',
  ],
  [
    'services/sts/sql/leases/setup-replica-sweeper.sql',
    'a85d2bccd0b22dc214e33faa906649e3788410f08292ab672e0ccb3df4a75b91',
  ],
  // Catalog loop: SELECT to kilo_lease_replica_read, excluding both protected tables. Revocation
  // grants only the checked tracked lease role, to the validated kilo_lease_replica_admin caller.
  [leaseSetup, 'e0b19086d0c1add8dd84a12c057e42d063e79402918521b42a7aea2f780b3e66'],
  // Memberships: uts_{app,pat,reader}_{a,b} get their own group; uts_owner gets those six logins;
  // the executing migration admin gets SET (not INHERIT) on uts_owner.
  [
    'services/uts/migrations/0000_roles.sql',
    '33779ebbb67568b5e341bb3d5081fe0958b7995a042f7472b61fa04ca9550e00',
  ],
  // Fixed audit partition DDL and SELECT producer; test only drops a partition.
  [
    'services/uts/migrations/0002_audit_outbox.sql',
    'fbbf47cd1876132e7b8c52d0f7b3fd1de67335058ebcde2498218b76f08d4f97',
  ],
  [
    'services/uts/test/db/maintenance-alerts.test.ts',
    '6dfea05406f27b3a8e8eb8a8c21a76c162cfb65bdb6fdc8268c4e89eae182703',
  ],
  // psql shell inputs: local user seed, bootstrap database, proxy/lease fixtures, UTS local setup.
  [
    '.kilo/cloud-agent-setup.sh',
    '9d0769483c76157952629a7edc69a876d10831fdd1093f62fa7870046d00a55b',
  ],
  [
    'scripts/verify-drizzle-bootstrap.sh',
    'a1dd79c88ccfe9a90321719208bc0148f80f0bd96c3456995483b6ab44feb8be',
  ],
  [
    'services/migration-proxy/test/e2e/run.sh',
    '54e7425da9845275a18cd417905d41e25e881a65c6e959802c6ebd70858d61a6',
  ],
  [
    'services/sts/sql/leases/check.sh',
    'a2abc3237a9503363e40ccff75eb0d873ed42785364fcd4769972a21e9664111',
  ],
  [
    'services/sts/sql/leases/check-browser-acl.sh',
    '221cce7f9babd93865cfd9f39aa38246c2320c7eeb74ccf077ceb36c078f563b',
  ],
  [
    'services/uts/scripts/local-db.sh',
    'f8666838f0032d669c033adddc233498e4fb66969c950d905c33a8e781d42ae6',
  ],
  // Fictional migration text only, for generated fixture tables and fixed app_rw/app_ro roles.
  [auditedGeneratedFixture, 'a41d29e51c33fa9541489d2895b3a388fd7c60ab234e7f4d89fbc2df64f8ff72'],
]);

const sqlComments = /\/\*[\s\S]*?\*\/|--[^\r\n]*/g;
const embeddedSqlComments = /\/\*[\s\S]*?\*\/|--(?=[ \t]|[\r\n]|$)[^\r\n]*/g;
const sqlFile = /\.p?sql$/i;
const dollarBody = /(\$(?:[a-zA-Z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$)([\s\S]*?)\1/g;

function sqlRunsGeneratedStatements(source: string): boolean {
  // Read executable tokens, not the spelling of the generated command. Inspect dollar-quoted
  // bodies too; skip literals and privilege/trigger uses of the EXECUTE keyword.
  const token =
    /--[^\r\n]*|\/\*|(?<tag>\$(?:[a-zA-Z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$)(?<body>[\s\S]*?)\k<tag>|(?<literal>[eE]'(?:''|\\[\s\S]|[^'\\])*'|'(?:''|[^'])*')|"(?:""|[^"])*"|\\(?:if|elif|echo|set|getenv)\b[^\r\n]*|::|:[a-zA-Z_]\w*|\\[a-zA-Z]+|[a-zA-Z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*|\S/g;
  const head: string[] = [];
  let previous = '';
  let match: RegExpExecArray | null;
  while ((match = token.exec(source))) {
    const word = match[0].toLowerCase();
    if (word === '/*') {
      // PostgreSQL block comments can nest.
      const delimiter = /\/\*|\*\//g;
      delimiter.lastIndex = token.lastIndex;
      let depth = 1;
      while (depth > 0) {
        const next = delimiter.exec(source);
        if (!next) return false;
        depth += next[0] === '/*' ? 1 : -1;
      }
      token.lastIndex = delimiter.lastIndex;
      continue;
    }
    if (word.startsWith('--')) continue;
    if (word === ';' || word.startsWith('\\')) head.length = 0;
    if (word === 'dblink_exec' || /^:[a-z_]/.test(word)) return true;
    if (word === 'execute' && previous !== 'grant' && previous !== 'revoke') {
      const index = head[1] === 'or' && head[2] === 'replace' ? 3 : 1;
      if (
        head[0] !== 'create' ||
        head[head[index] === 'constraint' ? index + 1 : index] !== 'trigger'
      ) {
        return true;
      }
    }
    const body = match.groups?.body;
    if (body !== undefined && sqlRunsGeneratedStatements(body)) return true;
    // Single-quoted procedural bodies can be escaped or concatenated by PostgreSQL itself.
    if (match.groups?.literal && (head[0] === 'do' || previous === 'as')) return true;
    if (word !== ';' && !word.startsWith('\\') && head.length < 5) head.push(word);
    previous = word;
  }
  return false;
}

function hasDynamicSqlSource(file: string, source: string): boolean {
  if (/\\gexec\b/i.test(source)) return true;
  if (sqlFile.test(file)) return sqlRunsGeneratedStatements(source);
  const shell = /\.(?:sh|bash|ya?ml)$/i.test(file) || /^#![^\r\n]*\b(?:ba)?sh\b/.test(source);
  if ((shell && /\bpsql\b/i.test(source)) || /\bdblink_exec\s*\(/i.test(source)) return true;
  for (const [, , body] of source.matchAll(dollarBody)) {
    if (sqlRunsGeneratedStatements(body)) return true;
  }
  return false;
}

function classifySqlProducer(file: string, source: string): string[] {
  const reviewed = reviewedSqlProducers.get(file);
  if (!reviewed && !hasDynamicSqlSource(file, source)) return [];
  if (createHash('sha256').update(source).digest('hex') !== reviewed) {
    throw new Error(`${file}: unclassified dynamic SQL producer; review the complete source`);
  }
  return file === leaseSetup ? [leaseReader] : [];
}

function staticNames(list: string): string[] {
  return [...list.matchAll(new RegExp(identifier, 'gi'))].map(([name]) =>
    name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name.toLowerCase()
  );
}

function staticBroadTableGrantees(file: string, source: string): string[] {
  const normalized = source
    .replace(sqlFile.test(file) ? sqlComments : embeddedSqlComments, ' ')
    .replace(/(['"`])\s*(?:\+|\|\|)\s*\1|\\\r?\n/g, '');
  const grants: string[] = [];
  const defaults = /\balter\s+default\s+privileges\b[^;'`]*/gi;
  for (const [statement] of normalized.matchAll(defaults)) {
    const match = new RegExp(
      `^alter\\s+default\\s+privileges(?:\\s+for\\s+(?:role|user)\\s+${identifiers})?(?:\\s+in\\s+schema\\s+${identifiers})?\\s+(grant|revoke)\\s+(.+?)\\s+on\\s+(tables|sequences|functions|routines|types|schemas)\\s+(to|from)\\s+(${identifiers})(?:\\s+with\\s+grant\\s+option|\\s+restrict|\\s+cascade)?\\s*$`,
      'is'
    ).exec(statement);
    if (!match || (match[1].toLowerCase() === 'grant') !== (match[4].toLowerCase() === 'to')) {
      throw new Error(`${file}: unclassified ALTER DEFAULT PRIVILEGES statement`);
    }
    if (match[1].toLowerCase() === 'grant' && match[3].toLowerCase() === 'tables') {
      if (!new RegExp(`^${privileges}$`, 'i').test(match[2])) {
        throw new Error(`${file}: unclassified default table privileges`);
      }
      grants.push(...staticNames(match[5]));
    }
  }

  const boundary = /[;'`]/g;
  const blanketVerb = new RegExp(`\\b(grant|revoke)\\s+${privileges}\\s*$`, 'i');
  const blanketRecipient = new RegExp(
    `^\\s+in\\s+schema\\s+${identifiers}\\s+to\\s+(${identifiers})(?:\\s+with\\s+grant\\s+option)?\\s*$`,
    'i'
  );
  let start = 0;
  let end: RegExpExecArray | null | undefined;
  let classifiedThrough = 0;
  for (const marker of normalized.matchAll(/\bon\s+all\s+tables\b/gi)) {
    if (marker.index < classifiedThrough) {
      throw new Error(`${file}: multiple ON ALL TABLES markers in one statement`);
    }
    if (end === undefined) end = boundary.exec(normalized);
    while (end && end.index < marker.index) {
      start = end.index + 1;
      end = boundary.exec(normalized);
    }
    classifiedThrough = end?.index ?? normalized.length;
    const verb = blanketVerb.exec(normalized.slice(start, marker.index));
    if (verb?.[1].toLowerCase() === 'revoke') continue;
    const match = blanketRecipient.exec(
      normalized.slice(marker.index + marker[0].length, classifiedThrough)
    );
    if (!verb || !match) throw new Error(`${file}: unclassified ON ALL TABLES statement`);
    grants.push(...staticNames(match[1]));
  }
  if (file === leaseSetup && grants.length > 0) {
    throw new Error(`${file}: lease setup must not grant blanket table access`);
  }

  // Keep detecting unresolved literal templates outside the reviewed producer set. Inspect the
  // complete grant clause for substitution syntax, not individual placeholder positions.
  if (!reviewedSqlProducers.has(file)) {
    for (const fragment of normalized.split(/[;'`]/)) {
      const clause = /^\s*grant\s+([\s\S]*)/i.exec(fragment)?.[1];
      if (
        clause &&
        /[%$:{]/.test(clause) &&
        (sqlFile.test(file) || /\b(?:on|to)\b/i.test(clause))
      ) {
        throw new Error(`${file}: unclassified GRANT template`);
      }
    }
  }
  return grants;
}

function broadTableGrantees(file: string, source: string): string[] {
  const generatedGrants = classifySqlProducer(file, source);
  return [...staticBroadTableGrantees(file, source), ...generatedGrants];
}

function revokedReaders(sql: string): Set<string> {
  const escapedTarget = target.replaceAll('.', '\\.');
  const revokes = new RegExp(
    `^\\s*REVOKE ALL ON TABLE ${escapedTarget} FROM (${identifier}) RESTRICT;`,
    'gim'
  );
  return new Set(
    [...sql.replace(sqlComments, ' ').matchAll(revokes)].flatMap(([, name]) => staticNames(name))
  );
}

it('revokes PUBLIC and every versioned broad table grant recipient from both browser tables', () => {
  const indexed = execFileSync('git', ['ls-files', '--stage', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  }).split('\0');
  const extraScripts: string[] = [];
  const sqlSources: string[] = [];
  for (const entry of indexed) {
    const file = entry.slice(entry.indexOf('\t') + 1);
    if (sqlFile.test(file)) sqlSources.push(file);
    const extensionlessScript = extname(file) === '' && /(?:^|\/)(?:scripts|hooks)\//.test(file);
    if (entry.startsWith('100755 ') || extensionlessScript) extraScripts.push(`:(literal)${file}`);
  }
  // Scan SQL inputs independently. An EXECUTE or \gexec can run text that never contains a
  // literal GRANT (or ALTER DEFAULT PRIVILEGES) in version control.
  const tracked = execFileSync(
    'git',
    [
      'grep',
      '-Ilz',
      '-iE',
      '(^|[^[:alnum:]_])(grant|execute|psql|dblink_exec)([^[:alnum:]_]|$)|\\\\gexec',
      '--',
      '*.sh',
      '*.bash',
      '*.ts',
      '*.tsx',
      '*.mts',
      '*.cts',
      '*.js',
      '*.jsx',
      '*.mjs',
      '*.cjs',
      '*.py',
      '*.rb',
      '*.yml',
      '*.yaml',
      '*.tf',
      '*.toml',
      '*.jsonc',
      '*.go',
      '*.rs',
      'package.json',
      '**/package.json',
      'Dockerfile*',
      '**/Dockerfile*',
      ...extraScripts,
    ],
    { cwd: root, encoding: 'utf8' }
  ).split('\0');
  const sources = new Map<string, string[]>();
  for (const file of new Set([...sqlSources, ...tracked, ...reviewedSqlProducers.keys()])) {
    if (!file || file === 'packages/db/src/browser-acl-inventory.test.ts') continue;
    const source = readFileSync(join(root, file), 'utf8');
    const grantees = broadTableGrantees(file, source);
    if (grantees.length > 0) sources.set(file, grantees);
  }
  expect(sources.get(leaseSetup)).toContain(leaseReader);
  expect(sources.get('services/uts/migrations/0003_access.sql')).toContain('uts_reader');

  const expected = new Set(['public', ...[...sources.values()].flat()]);
  const actual = revokedReaders(readFileSync(join(root, migration), 'utf8'));
  const uncovered = [...sources].flatMap(([file, grantees]) =>
    grantees.filter(grantee => !actual.has(grantee)).map(grantee => `${file}: ${grantee}`)
  );
  expect(uncovered).toEqual([]);
  expect(actual).toEqual(expected);
});

it('reads multiline and quoted grants without conflating unrelated default privileges', () => {
  expect(
    broadTableGrantees(
      'fixture.sql',
      `
      ALTER DEFAULT /* creation policy */ PRIVILEGES FOR ROLE postgres IN SCHEMA public
      GRANT SELECT ON TABLES TO "Stage.Reader", prod_reader;
      GRANT SELECT ON ALL
      -- replica maintenance
      TABLES IN SCHEMA other TO another_reader WITH GRANT OPTION;
      ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO function_reader;
      ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM old_reader;
      GRANT SELECT ON TABLE public.unrelated TO unrelated_reader;
    `
    )
  ).toEqual(['Stage.Reader', 'prod_reader', 'another_reader']);
});

it('reads grants embedded in shell invocations without a SQL semicolon', () => {
  expect(
    staticBroadTableGrantees(
      'fixture.sh',
      "psql --no-psqlrc -c 'GRANT SELECT ON ALL TABLES IN SCHEMA public TO shell_reader'"
    )
  ).toEqual(['shell_reader']);
});

it('requires review even for a blanket grant assembled from literal fragments', () => {
  const source =
    "DO $$ BEGIN EXECUTE 'GR' || 'ANT SELECT ON ALL TABLES IN SCHEMA public TO joined_reader'; END $$;";
  expect(source).not.toMatch(/\bgrant\b/i);
  expect(() => broadTableGrantees('fixture.sql', source)).toThrow(/unclassified dynamic SQL/);
});

it('rejects a widened lease setup grant generator even at its audited path', () => {
  const setup = readFileSync(join(root, leaseSetup), 'utf8');
  const widened = setup.replace(
    "'web_browser_authorities', 'web_browser_continuations'",
    "'unrelated'"
  );
  expect(() => broadTableGrantees(leaseSetup, widened)).toThrow(/unclassified dynamic SQL/);
});

it('does not exempt an extra producer within an audited source', () => {
  const setup = readFileSync(join(root, leaseSetup), 'utf8');
  expect(() =>
    broadTableGrantees(leaseSetup, `${setup}\nDO $$ BEGIN EXECUTE statement; END $$;`)
  ).toThrow(/unclassified dynamic SQL/);
});

it('rejects a renewed lease default even when its recipient already has a historical revoke', () => {
  const setup = readFileSync(join(root, leaseSetup), 'utf8');
  expect(() =>
    staticBroadTableGrantees(
      leaseSetup,
      `${setup}\nALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${leaseReader};`
    )
  ).toThrow(/must not grant blanket table access/);
});

it.each([
  'ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO %I;',
  'GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role};',
  'GRANT ${privilege} ON ALL TABLES IN SCHEMA public TO reporting;',
  'GRANT SELECT ON %s TO reporting;',
  'GRANT SELECT ON ' + "' + 'ALL TABLES IN SCHEMA public TO ${role};",
])('rejects unresolved grant literals instead of silently ignoring them: %s', source => {
  expect(() => broadTableGrantees('fixture.sh', source)).toThrow(/unclassified/);
});

it.each([
  "EXECUTE 'GRANT SELECT ON ' || target_scope;",
  "EXECUTE 'GRANT SELECT ON ' || 'ALL TABLES IN SCHEMA public TO ' || quote_ident(role_name);",
  "EXECUTE format('GRANT SELECT ON ALL %s IN SCHEMA public TO reporting', relation_kind);",
  "EXECUTE format('GRANT SELECT ON TABLE public.accounts TO %I', role_name);",
  "EXECUTE format('GRANT %I TO %I WITH INHERIT TRUE, SET FALSE', role_name, member_name);",
  "EXECUTE format('GRANT %s ON TABLE public.accounts TO reporting', privilege);",
  "EXECUTE format('GRANT %1$s ON TABLE public.accounts TO reporting', privilege);",
  "EXECUTE format('GRANT %s', grant_clause);",
  "EXECUTE 'GRANT ' || grant_clause;",
  "EXECUTE format('  GRANT %s', grant_clause);",
  "EXECUTE format(E'GRANT %s', grant_clause);",
])('rejects an unreviewed SQL EXECUTE regardless of the text it assembles: %s', statement => {
  expect(() => broadTableGrantees('fixture.sql', `DO $$ BEGIN ${statement} END $$;`)).toThrow(
    /unclassified dynamic SQL/
  );
});

it.each([
  ['fixture.sql', "SELECT 'ALTER DE' || 'FAULT PRIVILEGES ' || suffix \\gexec"],
  [
    'fixture.sql',
    "DO $$ DECLARE statement text; BEGIN statement := 'GR' || tail; EXECUTE statement; END $$;",
  ],
  [
    'fixture.sh',
    'sql="GR"; sql+="ANT SELECT ON ALL TABLES IN SCHEMA public TO reader"; psql -c "$sql"',
  ],
])('rejects generated SQL without a literal GRANT keyword in %s', (file, source) => {
  expect(source).not.toMatch(/\bgrant\b/i);
  expect(() => broadTableGrantees(file, source)).toThrow(/unclassified dynamic SQL/);
});
