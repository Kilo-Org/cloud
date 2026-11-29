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
    .replace(/['"`]\s*\+\s*['"`]|\\\r?\n/g, ' ');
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

  const allTables = /\b(grant|revoke)\s+([^;{}]*?)\bon\s+all\s+tables\b([^;'`]*)/gi;
  const allTablesGrants = [...normalized.matchAll(allTables)];
  const allTablesMarkers = [...normalized.matchAll(/\bon\s+all\s+tables\b/gi)];
  if (allTablesGrants.length !== allTablesMarkers.length) {
    throw new Error(`${file}: unclassified ON ALL TABLES statement`);
  }
  for (const [, verb, access, body] of allTablesGrants) {
    if (verb.toLowerCase() === 'revoke') continue;
    const match = new RegExp(
      `^\\s+in\\s+schema\\s+${identifiers}\\s+to\\s+(${identifiers})(?:\\s+with\\s+grant\\s+option)?\\s*$`,
      'i'
    ).exec(body);
    if (!match || !new RegExp(`^${privileges}$`, 'i').test(access.trim())) {
      throw new Error(`${file}: unclassified GRANT ON ALL TABLES statement`);
    }
    grants.push(...staticNames(match[1]));
  }

  const dynamicTarget = new RegExp(
    `\\bgrant\\s+(?:${privileges}|%[sI]|\\$\\{[^}]*\\})\\s+on\\s+(?:table\\s+)?(?:%|\\$|:|\\{)[^;]*`,
    'gi'
  );
  for (const [statement] of normalized.matchAll(dynamicTarget)) {
    if (
      file !== auditedGeneratedFixture ||
      !/^GRANT (?:SELECT, INSERT, UPDATE, DELETE ON \$\{table\} TO app_rw|SELECT ON \$\{table\} TO app_ro)$/.test(
        statement
      )
    ) {
      throw new Error(`${file}: unclassified dynamic GRANT target`);
    }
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
  expect(sources.get('services/sts/sql/leases/setup.sql')).toContain('kilo_lease_replica_read');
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
      GRANT %I TO %I WITH INHERIT TRUE, SET FALSE;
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

it.each([
  'ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO %I;',
  'GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role};',
  'GRANT ${privilege} ON ALL TABLES IN SCHEMA public TO reporting;',
  'GRANT SELECT ON %s TO reporting;',
  'GRANT SELECT ON ' + "' + 'ALL TABLES IN SCHEMA public TO ${role};",
])('rejects an unresolved broad grant instead of silently ignoring it: %s', source => {
  expect(() => broadTableGrantees('fixture.sh', source)).toThrow(/unclassified/);
});
