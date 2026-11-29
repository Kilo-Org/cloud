import { execFileSync } from 'node:child_process';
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
const leaseGrant = `GRANT SELECT ON TABLE %I.%I TO ${leaseReader}`;
const leaseGrantBlock = `DO $$
DECLARE
  relation record;
BEGIN
  FOR relation IN
    SELECT n.nspname, c.relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND c.relname NOT IN ('web_browser_authorities', 'web_browser_continuations')
  LOOP
    EXECUTE pg_catalog.format('${leaseGrant}', relation.nspname, relation.relname);
  END LOOP;
END
$$;`.replace(/\s+/g, ' ');
const auditedMembershipGrants = new Map([
  [leaseSetup, ['GRANT %I TO %I WITH INHERIT TRUE, SET FALSE']],
  [
    'services/uts/migrations/0000_roles.sql',
    [
      'GRANT %I TO %I WITH INHERIT TRUE, SET FALSE',
      'GRANT %I TO uts_owner WITH INHERIT TRUE, SET FALSE',
    ],
  ],
]);

const sqlComments = /\/\*[\s\S]*?\*\/|--[^\r\n]*/g;
const embeddedSqlComments = /\/\*[\s\S]*?\*\/|--(?=[ \t]|[\r\n]|$)[^\r\n]*/g;

function staticNames(list: string): string[] {
  return [...list.matchAll(new RegExp(identifier, 'gi'))].map(([name]) =>
    name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name.toLowerCase()
  );
}

function broadTableGrantees(file: string, source: string): string[] {
  const normalized = source
    .replace(/\.p?sql$/i.test(file) ? sqlComments : embeddedSqlComments, ' ')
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

  const placeholder = '(?:[%$:{]|[\'"\\x60]\\s*(?:\\|\\||\\+))';
  const dynamicRoleOrPrivilege =
    '(?:%(?:[0-9]+\\$)?[sIL]|\\$\\{[^;}]*\\}|\\$[a-z_][a-z0-9_]*|:[a-z_][a-z0-9_]*)';
  const unresolvedGrantTail = new RegExp(
    `\\bexecute\\s+(?:(?:pg_catalog\\.)?format\\s*\\(\\s*'grant\\s+${dynamicRoleOrPrivilege}\\s*'\\s*[,)]|'grant\\s*'\\s*\\|\\|)`,
    'i'
  );
  if (unresolvedGrantTail.test(normalized)) {
    throw new Error(`${file}: unclassified dynamic GRANT tail`);
  }
  const dynamicObjectOrRecipient = [
    `(?:table\\s+|all\\s+)?${placeholder}`,
    `(?:table\\s+)?${identifier}(?:\\s*\\.\\s*${identifier})?\\s+to\\s+${placeholder}`,
  ].join('|');
  const dynamicGrant = new RegExp(
    `\\bgrant\\s+(?:${privileges}\\s+on\\s+(?:${dynamicObjectOrRecipient})|${dynamicRoleOrPrivilege}\\s+(?:on|to)\\b)[^;'\\x60]*`,
    'gi'
  );
  const auditedLeaseBlocks =
    file === leaseSetup
      ? [...normalized.matchAll(/\bDO\s+\$\$[\s\S]*?\$\$;/gi)].filter(
          ([block]) => block.replace(/\s+/g, ' ') === leaseGrantBlock
        )
      : [];
  for (const grant of normalized.matchAll(dynamicGrant)) {
    const [statement] = grant;
    if (
      statement === leaseGrant &&
      auditedLeaseBlocks.some(
        block => grant.index >= block.index && grant.index < block.index + block[0].length
      )
    ) {
      grants.push(leaseReader);
      continue;
    }
    if (auditedMembershipGrants.get(file)?.includes(statement)) continue;
    if (
      file === auditedGeneratedFixture &&
      /^GRANT (?:SELECT, INSERT, UPDATE, DELETE ON \$\{table\} TO app_rw|SELECT ON \$\{table\} TO app_ro)$/.test(
        statement
      )
    ) {
      continue;
    }
    throw new Error(`${file}: unclassified dynamic GRANT statement`);
  }
  return grants;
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
  const extraScripts = execFileSync('git', ['ls-files', '--stage', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
    .split('\0')
    .flatMap(entry => {
      const file = entry.slice(entry.indexOf('\t') + 1);
      const extensionlessScript = extname(file) === '' && /(?:^|\/)(?:scripts|hooks)\//.test(file);
      return entry.startsWith('100755 ') || extensionlessScript ? [`:(literal)${file}`] : [];
    });
  const tracked = execFileSync(
    'git',
    [
      'grep',
      '-Ilz',
      '-iE',
      '(^|[^[:alnum:]_])grant([^[:alnum:]_]|$)',
      '--',
      '*.sql',
      '*.psql',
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
  for (const file of tracked) {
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
    broadTableGrantees(
      'fixture.sh',
      "psql --no-psqlrc -c 'GRANT SELECT ON ALL TABLES IN SCHEMA public TO shell_reader'"
    )
  ).toEqual(['shell_reader']);
});

it('reads literal blanket grants concatenated in PL/pgSQL EXECUTE statements', () => {
  expect(
    broadTableGrantees(
      'fixture.sql',
      "DO $$ BEGIN EXECUTE 'GRANT SELECT ON ' || 'ALL TABLES IN SCHEMA public TO joined_reader'; END $$;"
    )
  ).toEqual(['joined_reader']);
});

it('rejects a widened lease setup grant generator even at its audited path', () => {
  const widened = leaseGrantBlock.replace(
    "'web_browser_authorities', 'web_browser_continuations'",
    "'unrelated'"
  );
  expect(() => broadTableGrantees(leaseSetup, widened)).toThrow(/unclassified dynamic GRANT/);
});

it('does not exempt the same grant template outside the audited lease setup block', () => {
  expect(() =>
    broadTableGrantees(leaseSetup, `${leaseGrantBlock} EXECUTE format('${leaseGrant}', a, b);`)
  ).toThrow(/unclassified dynamic GRANT/);
});

it('rejects a renewed lease default even when its recipient already has a historical revoke', () => {
  expect(() =>
    broadTableGrantees(
      leaseSetup,
      `${leaseGrantBlock} ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${leaseReader};`
    )
  ).toThrow(/must not grant blanket table access/);
});

it.each([
  'ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO %I;',
  'GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role};',
  'GRANT ${privilege} ON ALL TABLES IN SCHEMA public TO reporting;',
  'GRANT SELECT ON %s TO reporting;',
  'GRANT SELECT ON ' + "' + 'ALL TABLES IN SCHEMA public TO ${role};",
  "EXECUTE 'GRANT SELECT ON ' || target_scope;",
  "EXECUTE 'GRANT SELECT ON ' || 'ALL TABLES IN SCHEMA public TO ' || quote_ident(role_name);",
  "EXECUTE format('GRANT SELECT ON ALL %s IN SCHEMA public TO reporting', relation_kind);",
  "EXECUTE format('GRANT SELECT ON TABLE public.accounts TO %I', role_name);",
  "EXECUTE format('GRANT %I TO %I WITH INHERIT TRUE, SET FALSE', role_name, member_name);",
  "EXECUTE format('GRANT %s ON TABLE public.accounts TO reporting', privilege);",
  "EXECUTE format('GRANT %1$s ON TABLE public.accounts TO reporting', privilege);",
  "EXECUTE format('GRANT %s', grant_clause);",
  "EXECUTE 'GRANT ' || grant_clause;",
])('rejects an unresolved broad grant instead of silently ignoring it: %s', source => {
  expect(() => broadTableGrantees('fixture.sh', source)).toThrow(/unclassified/);
});
