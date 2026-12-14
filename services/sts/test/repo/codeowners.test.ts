import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSync } from 'oxc-parser';
import { expect, it } from 'vitest';
import { repoRoot, serviceRoot } from './repo';

// Read the private map without creating a production export for a repository-only check.
function dedicatedScriptNames(): string[] {
  const path = join(serviceRoot, 'src/policy/load.ts');
  const { program, errors } = parseSync(path, readFileSync(path, 'utf8'));
  expect(errors).toEqual([]);
  const loader = program.body
    .map(statement =>
      statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
    )
    .find(node => node?.type === 'FunctionDeclaration' && node.id?.name === 'loadPolicyDocuments');
  if (loader?.type !== 'FunctionDeclaration') throw new Error('Expected STS loadPolicyDocuments');
  const owners = loader.body?.body
    .flatMap(statement => (statement.type === 'VariableDeclaration' ? statement.declarations : []))
    .find(
      node => node.id.type === 'Identifier' && node.id.name === 'DEDICATED_SCRIPT_OWNERS'
    )?.init;
  if (owners?.type !== 'ObjectExpression' || owners.properties.length === 0) {
    throw new Error('Expected a non-empty DEDICATED_SCRIPT_OWNERS map in STS policy loading');
  }
  return owners.properties.map(property => {
    if (property.type === 'Property' && !property.computed) {
      const { key } = property;
      if (key.type === 'Identifier') return key.name;
      if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    }
    throw new Error('Expected a literal script name in DEDICATED_SCRIPT_OWNERS');
  });
}

it('requires cloud code owners for dedicated STS deploy scripts and their trust boundaries', () => {
  const requiredPaths = [
    ...dedicatedScriptNames().map(script => `/services/${script}/`),
    '/services/audit-relay/',
    '/packages/worker-uts-auth/',
    '/packages/secrets-client/',
    '/packages/service-token-client/',
    '/packages/worker-utils/src/internal-service-receiver.ts',
  ];
  const ownersByPath = new Map<string, string[]>();
  for (const line of readFileSync(join(repoRoot, '.github/CODEOWNERS'), 'utf8').split('\n')) {
    const [pattern, ...owners] = line.split('#', 1)[0].trim().split(/\s+/);
    if (pattern !== '') ownersByPath.set(pattern, owners);
  }
  const missing = requiredPaths.filter(
    path => !ownersByPath.get(path)?.includes('@Kilo-Org/cloud-codeowners')
  );
  expect(missing).toEqual([]);
});
