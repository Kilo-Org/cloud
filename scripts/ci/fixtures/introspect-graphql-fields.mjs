import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const TYPES = [
  'Query',
  'RateLimit',
  'Repository',
  'Ref',
  'GitObject',
  'Commit',
  'CheckSuiteConnection',
  'CheckSuite',
  'CheckRunConnection',
  'WorkflowRun',
  'Workflow',
  'PageInfo',
  'Node',
];

function namedType(type) {
  let current = type;
  while (current?.ofType) current = current.ofType;
  return current?.name ?? null;
}

const types = {};
for (const name of TYPES) {
  const query = `query { t: __type(name:"${name}") { kind fields { name args { name } type { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } } }`;
  const output = execFileSync('gh', ['api', 'graphql', '-f', `query=${query}`], {
    encoding: 'utf8',
  });
  const parsed = JSON.parse(output);
  const found = parsed?.data?.t;
  if (!found?.fields) throw new Error(`introspection failed for ${name}: ${output.slice(0, 200)}`);
  types[name] = {
    kind: found.kind,
    fields: found.fields.map(field => {
      const type = namedType(field.type);
      return TYPES.includes(type) && field.args.length
        ? { name: field.name, type, args: field.args.map(arg => arg.name) }
        : { name: field.name, type };
    }),
  };
}

const fixture = {
  _generated: {
    method:
      'gh api graphql introspection (__type fields, named return types and arguments of selectable fields)',
    date: new Date().toISOString().slice(0, 10),
    command: 'node scripts/ci/fixtures/introspect-graphql-fields.mjs',
    types: TYPES,
  },
  types,
};

writeFileSync(
  new URL('./github-graphql-fields.json', import.meta.url),
  JSON.stringify(fixture, null, 2) + '\n'
);
console.log(`wrote ${TYPES.length} types`);
